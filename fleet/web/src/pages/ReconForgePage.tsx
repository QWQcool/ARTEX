import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Download, FileSpreadsheet, RefreshCw } from 'lucide-react';
import { apiFetch, apiUploadRawFile, withTokenQuery } from '../api';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_SECONDARY } from '../components/ui';
import { formatBytes } from '../taskTemplates';
import type { ReconRunRecord, TemplateAttachmentRecord, XlsxSheetSummary } from '../types';

interface ReconForgePageProps {
  notify: (type: 'success' | 'error', msg: string) => void;
}

interface WorkbookPreview {
  attachment: TemplateAttachmentRecord;
  sheets: XlsxSheetSummary[];
}

const statusLabels = {
  completed: '已完成',
  cancelled: '已中止',
  failed: '失败',
  running: '历史记录未结束',
};

export const ReconForgePage: React.FC<ReconForgePageProps> = ({ notify }) => {
  const [runs, setRuns] = useState<ReconRunRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<WorkbookPreview | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const loadHistory = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const result = await apiFetch<{ runs: ReconRunRecord[] }>('/api/recon/runs?limit=100', { signal });
      if (!signal?.aborted) setRuns(result.runs);
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadHistory(controller.signal);
    return () => controller.abort();
  }, [loadHistory]);

  const inspectFile = async (file: File) => {
    setUploading(true);
    setPreview(null);
    try {
      const { attachment } = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>(
        '/api/attachments/upload', file,
      );
      const result = await apiFetch<WorkbookPreview>('/api/recon/inspect-sheets', {
        method: 'POST',
        body: JSON.stringify({ attachment_id: attachment.id }),
      });
      setPreview(result);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="space-y-5 text-sm">
      <p className="text-ink-secondary">在线资产生产已隔离。可查阅历史记录、下载已有报表，或查看本地表格结构。</p>
      <section className="bg-surface border border-line rounded-xl overflow-hidden">
        <div className="p-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-semibold text-ink">工作表预览</h2>
            <p className="mt-1 text-xs text-ink-muted">所选文件会作为附件上传到总控，供查看工作表名称、行数和表头。</p>
          </div>
          <input
            ref={fileInput}
            type="file"
            className="hidden"
            accept=".xlsx,.xlsm,.csv,.tsv"
            disabled={uploading}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void inspectFile(file);
            }}
          />
          <button type="button" disabled={uploading} onClick={() => fileInput.current?.click()}
            className={`inline-flex items-center gap-2 px-3 py-2 text-xs ${BTN_SECONDARY}`}>
            <FileSpreadsheet className="w-4 h-4" />
            {uploading ? '正在读取…' : '上传表格'}
          </button>
        </div>
        {preview && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <caption className="px-4 pb-3 text-left text-ink-muted break-all">
                {preview.attachment.original_name} · {formatBytes(preview.attachment.size_bytes)} · {preview.sheets.length} 个工作表
              </caption>
              <thead className="bg-subtle text-ink-secondary">
                <tr>
                  <th className="px-4 py-2">工作表</th>
                  <th className="px-4 py-2">行数</th>
                  <th className="px-4 py-2">表头示例</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {preview.sheets.map((sheet) => (
                  <tr key={sheet.index}>
                    <td className="px-4 py-3 text-ink">{sheet.name}</td>
                    <td className="px-4 py-3 tabular-nums">{sheet.row_count}</td>
                    <td className="px-4 py-3 text-ink-secondary break-words">{sheet.sample_headers.join(' · ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="bg-surface border border-line rounded-xl divide-y divide-line">
        <div className="p-4 flex items-center justify-between gap-3">
          <h2 className="font-semibold text-ink">历史记录 <span className="text-xs font-normal text-ink-muted">最近 100 条</span></h2>
          <button type="button" disabled={loading} onClick={() => void loadHistory()}
            className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs ${BTN_SECONDARY}`}>
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {loading ? '加载中…' : '刷新'}
          </button>
        </div>
        {error && <p role="alert" className="p-4 text-rose-500">{error}</p>}
        {!loading && !error && !runs.length && <p className="p-6 text-center text-ink-muted">暂无历史记录</p>}
        {runs.map((run) => (
          <details key={run.id} className="p-4">
            <summary className="cursor-pointer text-ink break-words">
              <span className="font-medium mr-2">{run.title}</span>
              <StatusBadge status={run.status === 'running' ? 'unknown' : run.status} label={statusLabels[run.status]} />
              <span className="ml-2 text-xs text-ink-muted">{new Date(run.created_at).toLocaleString()}</span>
            </summary>
            <div className="mt-3 space-y-2 text-xs text-ink-secondary">
              <p>候选域名 {run.funnel.candidate_domains_total} · 验证域名 {run.funnel.verified_domains} · 实例 {run.funnel.verified_instances} · 重复记录 {run.funnel.dedup_skipped_count}</p>
              {run.progress_note && <p className="break-words">{run.progress_note}</p>}
              {run.summary?.warnings?.map((warning, i) => <p key={i} className="break-words">{warning}</p>)}
              {run.status === 'completed' && run.attachment_id && (
                <a href={withTokenQuery(`/api/attachments/${encodeURIComponent(run.attachment_id)}/download`)}
                  className={`inline-flex max-w-full items-center gap-2 px-3 py-1.5 ${BTN_SECONDARY}`}>
                  <Download className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">下载 {run.file_name || '历史报表'}</span>
                </a>
              )}
            </div>
          </details>
        ))}
      </section>
    </div>
  );
};
