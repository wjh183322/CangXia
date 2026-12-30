// Only fixed, public-facing messages leave the NAS browser boundary.
export class SourceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.status = code === 'SOURCE_RATE_LIMITED' ? 429 : 409;
  }
}

// Retry-After permits non-negative whole seconds or an HTTP date.
// An absent, malformed, or elapsed value is not an automatic retry time.
export function retryAfterSeconds(header, now=Date.now()) {
  if (typeof header !== 'string' || header.length>80) return;
  const value=header.trim();
  if (/^\d+$/.test(value)) {
    const seconds=Number(value);
    if (seconds>0 && Number.isSafeInteger(seconds) && now+seconds*1000<=8640000000000000)
      return seconds;
    return;
  }
  const deadline=Date.parse(value);
  if (deadline>now && new Date(deadline).toUTCString()===value) return Math.ceil((deadline-now)/1000);
}
