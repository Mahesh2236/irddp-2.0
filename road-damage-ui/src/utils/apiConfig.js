const rawApiUrl = (
  import.meta.env.VITE_API_BASE_URL || "http://localhost:8000"
).trim();

export const API_BASE_URL = /^https?:\/\//i.test(rawApiUrl)
  ? rawApiUrl.replace(/\/+$/, "")
  : `https://${rawApiUrl.replace(/^\/+|\/+$/g, "")}`;

export function getWebSocketUrl(path = "/ws/live-detect") {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  try {
    const parsed = new URL(API_BASE_URL);
    const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return `${wsProtocol}//${parsed.host}${basePath}${normalizedPath}`;
  } catch {
    const wsBase = API_BASE_URL.replace(/^http/i, "ws").replace(/\/+$/, "");
    return `${wsBase}${normalizedPath}`;
  }
}
