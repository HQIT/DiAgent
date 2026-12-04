/** 校验可安全放入 HTTP Authorization 的宿主凭据，不限制签发方格式。 */
export function isSafeBearerToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._~+/-]{1,2048}={0,2}$/.test(value);
}
