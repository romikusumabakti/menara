import { ApiError, apiErrorOf } from "@/web/api/client";

/**
 * Posts one file with XMLHttpRequest, the one browser API that reports upload
 * progress: `onProgress` gets 0..1, and 1 means sent, not stored. Rejects with
 * an ApiError (status 0 when the network failed), or an AbortError once
 * `signal` aborts.
 */
export function postWithProgress<T>(
  url: string,
  body: XMLHttpRequestBodyInit,
  options: {
    headers?: Record<string, string>;
    onProgress?: (fraction: number) => void;
    signal?: AbortSignal;
  } = {}
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const aborted = () =>
      reject(new DOMException("The upload was aborted.", "AbortError"));
    if (options.signal?.aborted) return aborted();
    options.signal?.addEventListener("abort", () => xhr.abort(), {
      once: true,
    });
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && event.total > 0) {
        options.onProgress?.(event.loaded / event.total);
      }
    });
    xhr.addEventListener("abort", aborted);
    xhr.addEventListener("error", () =>
      reject(new ApiError(0, "Network error"))
    );
    xhr.addEventListener("load", () => {
      const response = new Response(xhr.responseText, {
        status: xhr.status,
        headers: { "Content-Type": "application/json" },
      });
      if (xhr.status >= 200 && xhr.status < 300) {
        response.json().then(resolve, reject);
      } else {
        apiErrorOf(response).then(reject, reject);
      }
    });
    xhr.open("POST", url);
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      xhr.setRequestHeader(name, value);
    }
    xhr.send(body);
  });
}
