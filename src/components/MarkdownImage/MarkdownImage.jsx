import { useEffect, useState } from "react";
import { createSemaphore } from "../../lib/httpRetry";

import s from "./MarkdownImage.module.css";

// A stage's story body can embed a whole day's worth of photos. Rendered as
// plain <img> tags, the browser requests all of them at once and the server
// 429s the overflow — same root cause as the route geojson loading, just
// via native image loading instead of fetch(). Gate loads through a shared
// pool and retry with backoff instead.
const IMAGE_LOAD_CONCURRENCY = 4;
const MAX_RETRIES = 5;
const BASE_DELAY_MS = 600;

const imageSemaphore = createSemaphore(IMAGE_LOAD_CONCURRENCY);

function preload(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve();
    img.onerror = () => reject(new Error(`Failed to load ${src}`));
    img.src = src;
  });
}

export default function MarkdownImage({ src, alt, title }) {
  const [status, setStatus] = useState("loading");

  useEffect(() => {
    if (!src) return;

    let cancelled = false;
    setStatus("loading");

    (async () => {
      for (let attempt = 0; ; attempt++) {
        await imageSemaphore.acquire();
        try {
          await preload(src);
          if (!cancelled) setStatus("loaded");
          return;
        } catch {
          // keep retrying below
        } finally {
          imageSemaphore.release();
        }

        if (cancelled) return;
        if (attempt >= MAX_RETRIES) {
          setStatus("error");
          return;
        }

        const delay = BASE_DELAY_MS * 2 ** attempt + Math.random() * 200;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [src]);

  if (status === "error") {
    return (
      <span className={s.placeholder} title={alt}>
        Image unavailable
      </span>
    );
  }

  if (status === "loading") {
    return (
      <span
        className={`${s.placeholder} ${s.loading}`}
        aria-label="Loading image…"
      />
    );
  }

  return <img src={src} alt={alt} title={title} />;
}
