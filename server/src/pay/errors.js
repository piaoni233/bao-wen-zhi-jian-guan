// @ts-check
/**
 * 服务端 HTTP 错误（支付模块与入口共用）。
 * 业务层抛 HttpError，入口统一序列化为 { code, message, retryable }，
 * 绝不透传上游响应原文与堆栈。
 */
export class HttpError extends Error {
  /**
   * @param {number} status HTTP 状态码
   * @param {string} code 业务错误码（见 04 §2.2）
   * @param {string} message 用户可见提示
   * @param {boolean} [retryable=false]
   */
  constructor(status, code, message, retryable = false) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

/** 支付宝网关错误（内部使用，不直接透传给前端）。 */
export class AlipayError extends Error {
  /**
   * @param {string} code 网关返回码（如 40004）或内部码
   * @param {string} message
   * @param {{ subCode?: string|null, subMsg?: string|null, retryable?: boolean }} [opts]
   */
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'AlipayError';
    this.code = code;
    this.subCode = opts.subCode ?? null;
    this.subMsg = opts.subMsg ?? null;
    this.retryable = opts.retryable ?? false;
  }
}
