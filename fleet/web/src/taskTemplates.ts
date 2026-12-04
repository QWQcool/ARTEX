import type { AssetInterceptRuleInput, ScopeKindMode, TargetGateMode, TaskCredentialInput } from './types';

export interface GoalValidationResult {
  bytes: number;
  lengthOk: boolean;
  anchorOk: boolean;
  pass: boolean;
}

export function validateGoalGate(goal: string): GoalValidationResult {
  const bytes = new TextEncoder().encode(goal.trim()).length;
  const hasTargetPlaceholder = /\{(?:target|file_path|file|filename)\}/i.test(goal);
  const hasConcreteAnchor =
    /https?:\/\/|\b\d{1,3}(?:\.\d{1,3}){3}\b|localhost:\d+|\[targetless\]|[a-zA-Z0-9-]+\.[a-zA-Z]{2,}|\/\w+/i.test(
      goal,
    );
  const anchorOk = hasTargetPlaceholder || hasConcreteAnchor;
  const lengthOk = bytes >= 80;
  return {
    bytes,
    lengthOk,
    anchorOk,
    pass: lengthOk && anchorOk,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface StarterTaskTemplate {
  name: string;
  category: string;
  name_template: string;
  description: string;
  goal: string;
  intercept_rules: AssetInterceptRuleInput[];
  credentials: TaskCredentialInput[];
  linked_task_hint: string;
  scope_mode: ScopeKindMode;
  timeout_seconds: number;
  plan_heartbeat_seconds: number;
  target_gate: boolean;
  target_gate_mode: TargetGateMode;
  seed_first_intent: boolean;
  llm_rotate: boolean;
  coverage_enabled: boolean;
}

export const STARTER_TASK_TEMPLATES: StarterTaskTemplate[] = [
  {
    name: 'Web 综合授权渗透',
    category: 'Web 安全',
    name_template: '{target} · Web 综合渗透',
    description:
      '对目标 {target} 开展授权黑盒与灰盒结合的 Web 全面安全评估，重点覆盖入口测绘、认证会话、输入验证与高危业务逻辑。',
    goal: '对目标 {target} 进行全面授权 Web 渗透测试：探测开放端点、表单与接口参数，重点排查 SQL 注入、XSS、SSRF、命令执行、文件读取及未授权访问漏洞，并留存可复现的请求与响应证据。',
    intercept_rules: [],
    credentials: [],
    linked_task_hint: '',
    scope_mode: 'auto',
    timeout_seconds: 0,
    plan_heartbeat_seconds: 600,
    target_gate: true,
    target_gate_mode: 'auto',
    seed_first_intent: false,
    llm_rotate: true,
    coverage_enabled: true,
  },
  {
    name: 'API 越权与认证审计',
    category: 'API 安全',
    name_template: '{target} · API 审计',
    description:
      '针对 {target} 的 REST / GraphQL / OpenAPI 接口集合，核查鉴权边界、水平/垂直越权（IDOR/BOLA）、JWT 校验与速率限制。',
    goal: '针对 API 目标 {target} 开展接口安全与权限审计：枚举 REST/GraphQL 路由与 Swagger 文档，重点验证未授权访问、BOLA/IDOR 越权、JWT 伪造与敏感字段泄露，输出可验证 PoC 证据链。',
    intercept_rules: [],
    credentials: [],
    linked_task_hint: '',
    scope_mode: 'auto',
    timeout_seconds: 0,
    plan_heartbeat_seconds: 600,
    target_gate: true,
    target_gate_mode: 'auto',
    seed_first_intent: false,
    llm_rotate: true,
    coverage_enabled: true,
  },
  {
    name: '网段暴露面与弱口令探测',
    category: '基础设施与内网',
    name_template: '{target} · 暴露面探测',
    description:
      '对网段或主机 {target} 执行服务指纹识别、管理后台排查、常见组件弱口令与高危历史 CVE 验证。',
    goal: '对网段或主机目标 {target} 进行端口服务识别与暴露面评估：排查未授权管理控制台、数据库/缓存弱口令及常见高危组件历史漏洞，整理真实可达风险及复现证明并给出加固建议。',
    intercept_rules: [],
    credentials: [],
    linked_task_hint: '',
    scope_mode: 'auto',
    timeout_seconds: 0,
    plan_heartbeat_seconds: 600,
    target_gate: true,
    target_gate_mode: 'auto',
    seed_first_intent: false,
    llm_rotate: false,
    coverage_enabled: true,
  },
  {
    name: '多账号权限矩阵专项复测',
    category: '认证与业务',
    name_template: '{target} · 越权专项',
    description:
      '使用预设测试账号对 {target} 的核心业务流进行跨角色、跨租户越权及验证码/MFA 逻辑缺陷专项核验。',
    goal: '围绕目标 {target} 的登录态与多角色业务流进行越权专项测试：检查租户隔离、对象级权限校验、密码找回与审批状态篡改漏洞，保留不同角色对比请求的完整 HTTP 证据。',
    intercept_rules: [],
    credentials: [],
    linked_task_hint: '',
    scope_mode: 'auto',
    timeout_seconds: 0,
    plan_heartbeat_seconds: 600,
    target_gate: true,
    target_gate_mode: 'auto',
    seed_first_intent: true,
    llm_rotate: true,
    coverage_enabled: true,
  },
  {
    name: '表格资产清单批量渗透（.xlsx）',
    category: '清单驱动',
    name_template: '{filename}',
    description:
      '对附件 {file} 中的目标资产清单开展授权渗透测试。请优先基于内置 Scope 与附件内容梳理入口与资产，重点排查高危 Web 与服务风险。附件路径： {file_path}',
    goal: '请读取附件清单 {file_path} 中的全部测试目标与业务说明，按授权范围开展全面安全评估，重点排查未授权访问、注入、越权、敏感信息泄露与高危配置缺陷，并留存可复现的验证证据。',
    intercept_rules: [],
    credentials: [],
    linked_task_hint: '',
    scope_mode: 'auto',
    timeout_seconds: 0,
    plan_heartbeat_seconds: 600,
    target_gate: true,
    target_gate_mode: 'auto',
    seed_first_intent: false,
    llm_rotate: true,
    coverage_enabled: true,
  },
  {
    name: '表格清单 API 与凭据专项（.xlsx）',
    category: 'API 安全',
    name_template: '{filename} · API专项',
    description:
      '对附件 {file} 提供的接口域名、Swagger 地址或测试凭据列表执行接口鉴权与越权专项审计。附件路径： {file_path}',
    goal: '读取附件 {file_path} 中记录的 API 资产、端点列表与测试凭据信息，核查鉴权边界、水平/垂直越权（IDOR/BOLA）、Token 校验及敏感数据暴露问题，并整理验证报告与凭据结论。',
    intercept_rules: [],
    credentials: [],
    linked_task_hint: '',
    scope_mode: 'auto',
    timeout_seconds: 0,
    plan_heartbeat_seconds: 600,
    target_gate: true,
    target_gate_mode: 'auto',
    seed_first_intent: false,
    llm_rotate: true,
    coverage_enabled: true,
  },
];
