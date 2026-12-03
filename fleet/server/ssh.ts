import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import type { NodePublic, NodeSecrets } from './types.js';

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface ExecOptions {
  sudo?: boolean;
  sudoPassword?: string;
  timeoutMs?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

const SUDO_PROMPT = '[FLEET_SUDO_PROMPT]';

export class SSHConnection {
  private readonly client: Client;
  readonly username: string;
  readonly host: string;
  readonly port: number;
  private closed = false;
  private sftpPromise: Promise<SFTPWrapper> | null = null;
  private readonly closeListeners = new Set<() => void>();

  private constructor(client: Client, host: string, port: number, username: string) {
    this.client = client;
    this.host = host;
    this.port = port;
    this.username = username;

    this.client.on('close', () => {
      this.closed = true;
      this.sftpPromise = null;
      for (const fn of this.closeListeners) fn();
    });
    this.client.on('error', () => {
      this.closed = true;
    });
  }

  static connect(node: NodePublic, secrets: NodeSecrets, timeoutMs = 15000): Promise<SSHConnection> {
    return new Promise((resolve, reject) => {
      const client = new Client();
      let settled = false;

      const cfg: ConnectConfig = {
        host: node.host,
        port: node.ssh_port,
        username: node.ssh_user,
        readyTimeout: timeoutMs,
        keepaliveInterval: 15000,
        keepaliveCountMax: 4,
      };

      if (node.auth_type === 'key' && secrets.ssh_private_key) {
        cfg.privateKey = secrets.ssh_private_key;
        if (secrets.ssh_passphrase) {
          cfg.passphrase = secrets.ssh_passphrase;
        }
      } else {
        cfg.password = secrets.ssh_password;
        cfg.tryKeyboard = true;
      }

      client.on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
        finish(prompts.map(() => secrets.ssh_password || ''));
      });

      client.once('ready', () => {
        if (settled) return;
        settled = true;
        resolve(new SSHConnection(client, node.host, node.ssh_port, node.ssh_user));
      });

      client.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(new Error(`SSH 连接失败 (${node.host}:${node.ssh_port}): ${err.message}`));
      });

      client.once('timeout', () => {
        if (settled) return;
        settled = true;
        client.end();
        reject(new Error(`SSH 连接超时 (${node.host}:${node.ssh_port})`));
      });

      try {
        client.connect(cfg);
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    });
  }

  isClosed(): boolean {
    return this.closed;
  }

  onClose(fn: () => void): () => void {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.client.end();
    }
  }

  private getSftp(): Promise<SFTPWrapper> {
    if (this.closed) {
      return Promise.reject(new Error('SSH connection is closed'));
    }
    if (!this.sftpPromise) {
      this.sftpPromise = new Promise((resolve, reject) => {
        this.client.sftp((err, sftp) => {
          if (err) {
            this.sftpPromise = null;
            reject(err);
          } else {
            resolve(sftp);
          }
        });
      });
    }
    return this.sftpPromise;
  }

  exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    if (this.closed) {
      return Promise.reject(new Error('SSH connection is closed'));
    }

    const useSudo = Boolean(opts.sudo && this.username !== 'root');
    const wrappedCommand = useSudo
      ? opts.sudoPassword
        ? `sudo -S -p ${shellQuote(SUDO_PROMPT)} bash -lc ${shellQuote(command)}`
        : `sudo -n bash -lc ${shellQuote(command)}`
      : `bash -lc ${shellQuote(command)}`;

    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let sudoSent = false;
      let timer: NodeJS.Timeout | undefined;
      let finished = false;

      this.client.exec(wrappedCommand, (err, stream) => {
        if (err) {
          reject(err);
          return;
        }

        if (opts.timeoutMs && opts.timeoutMs > 0) {
          timer = setTimeout(() => {
            if (finished) return;
            finished = true;
            try {
              stream.close();
            } catch {
              // ignore
            }
            reject(new Error(`SSH 命令执行超时 (${Math.round(opts.timeoutMs! / 1000)}s)`));
          }, opts.timeoutMs);
        }

        stream.on('data', (data: Buffer) => {
          const text = data.toString('utf8');
          stdout += text;
          opts.onStdout?.(text);
        });

        stream.stderr.on('data', (data: Buffer) => {
          let text = data.toString('utf8');
          if (useSudo && opts.sudoPassword && !sudoSent && text.includes(SUDO_PROMPT)) {
            sudoSent = true;
            stream.write(opts.sudoPassword + '\n');
            text = text.replace(SUDO_PROMPT, '');
          }
          if (text) {
            stderr += text;
            opts.onStderr?.(text);
          }
        });

        stream.on('close', (code: number | null) => {
          if (timer) clearTimeout(timer);
          if (finished) return;
          finished = true;
          resolve({
            code: typeof code === 'number' ? code : 0,
            stdout,
            stderr,
          });
        });

        stream.on('error', (streamErr: Error) => {
          if (timer) clearTimeout(timer);
          if (finished) return;
          finished = true;
          reject(streamErr);
        });
      });
    });
  }

  async execChecked(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const res = await this.exec(command, opts);
    if (res.code !== 0) {
      const tail = (res.stderr || res.stdout).trim().split('\n').slice(-8).join('\n');
      throw new Error(`命令退出码 ${res.code}: ${tail || '(无输出)'}`);
    }
    return res;
  }

  async writeFile(
    remotePath: string,
    content: string | Buffer,
    opts: { mode?: number; sudo?: boolean; sudoPassword?: string } = {},
  ): Promise<void> {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const mode = opts.mode ?? 0o644;
    const useSudo = Boolean(opts.sudo && this.username !== 'root');
    const dir = path.posix.dirname(remotePath);

    if (!useSudo) {
      await this.execChecked(`mkdir -p ${shellQuote(dir)}`);
      const sftp = await this.getSftp();
      await new Promise<void>((resolve, reject) => {
        const ws = sftp.createWriteStream(remotePath, { mode });
        ws.on('close', () => resolve());
        ws.on('error', (err: Error) => reject(err));
        ws.end(buf);
      });
      return;
    }

    const tmpPath = `/tmp/.fleet-upload-${crypto.randomUUID()}`;
    const sftp = await this.getSftp();
    await new Promise<void>((resolve, reject) => {
      const ws = sftp.createWriteStream(tmpPath, { mode: 0o600 });
      ws.on('close', () => resolve());
      ws.on('error', (err: Error) => reject(err));
      ws.end(buf);
    });
    const modeOctal = mode.toString(8).padStart(3, '0');
    await this.execChecked(
      `mkdir -p ${shellQuote(dir)} && mv ${shellQuote(tmpPath)} ${shellQuote(remotePath)} && chmod ${modeOctal} ${shellQuote(remotePath)}`,
      { sudo: true, sudoPassword: opts.sudoPassword },
    );
  }

  async readFile(
    remotePath: string,
    opts: { sudo?: boolean; sudoPassword?: string } = {},
  ): Promise<string> {
    const useSudo = Boolean(opts.sudo && this.username !== 'root');
    if (useSudo) {
      const res = await this.execChecked(`cat ${shellQuote(remotePath)}`, {
        sudo: true,
        sudoPassword: opts.sudoPassword,
      });
      return res.stdout;
    }
    const sftp = await this.getSftp();
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const rs = sftp.createReadStream(remotePath);
      rs.on('data', (d: Buffer) => chunks.push(d));
      rs.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      rs.on('error', (err: Error) => reject(err));
    });
  }

  async downloadFile(remotePath: string, localPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    const sftp = await this.getSftp();
    await new Promise<void>((resolve, reject) => {
      sftp.fastGet(remotePath, localPath, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async uploadDirectory(
    localDir: string,
    remoteDir: string,
    opts: { sudo?: boolean; sudoPassword?: string; onFile?: (relPath: string) => void } = {},
  ): Promise<number> {
    const useSudo = Boolean(opts.sudo && this.username !== 'root');
    const stageDir = useSudo ? `/tmp/.fleet-dir-${crypto.randomUUID()}` : remoteDir;

    const files: Array<{ abs: string; rel: string }> = [];
    const dirs = new Set<string>(['.']);

    const walk = (cur: string, relBase: string) => {
      const entries = fs.readdirSync(cur, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        const abs = path.join(cur, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          dirs.add(rel);
          walk(abs, rel);
        } else if (entry.isFile()) {
          files.push({ abs, rel });
        }
      }
    };

    walk(localDir, '');

    const mkdirCmds = Array.from(dirs).map((d) =>
      shellQuote(d === '.' ? stageDir : `${stageDir}/${d}`),
    );
    if (mkdirCmds.length > 0) {
      await this.execChecked(`mkdir -p ${mkdirCmds.join(' ')}`);
    }

    const sftp = await this.getSftp();
    for (const f of files) {
      const remoteFile = `${stageDir}/${f.rel}`;
      const content = fs.readFileSync(f.abs);
      await new Promise<void>((resolve, reject) => {
        const ws = sftp.createWriteStream(remoteFile, { mode: 0o644 });
        ws.on('close', () => resolve());
        ws.on('error', (err: Error) => reject(err));
        ws.end(content);
      });
      opts.onFile?.(f.rel);
    }

    if (useSudo) {
      await this.execChecked(
        `mkdir -p ${shellQuote(remoteDir)} && cp -a ${shellQuote(stageDir)}/. ${shellQuote(remoteDir)}/ && rm -rf ${shellQuote(stageDir)}`,
        { sudo: true, sudoPassword: opts.sudoPassword },
      );
    }

    return files.length;
  }

  forwardOut(srcIP: string, srcPort: number, dstIP: string, dstPort: number): Promise<ClientChannel> {
    if (this.closed) {
      return Promise.reject(new Error('SSH connection is closed'));
    }
    return new Promise((resolve, reject) => {
      this.client.forwardOut(srcIP, srcPort, dstIP, dstPort, (err, stream) => {
        if (err) reject(err);
        else resolve(stream);
      });
    });
  }
}
