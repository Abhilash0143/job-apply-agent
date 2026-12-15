const DB_NAME = "job-apply-agent-share";
const STORE_NAME = "shared_payloads";
const CACHE_NAME = "job-apply-agent-v1";

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(["/", "/manifest.json", "/icon.svg"])).catch(() => {})
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function openShareDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id", autoIncrement: true });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveSharedPayload(payload) {
  const db = await openShareDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    store.add(payload);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  if (url.pathname === "/share-target" && event.request.method === "POST") {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const title = String(formData.get("title") || "");
          const text = String(formData.get("text") || "");
          const sharedUrl = String(formData.get("url") || "");
          const files = formData
            .getAll("screenshots")
            .filter((item) => item instanceof File && item.size > 0)
            .slice(0, 3);

          const screenshots = await Promise.all(
            files.map(async (file) => ({
              name: file.name || "screenshot.png",
              type: file.type || "image/png",
              buffer: await file.arrayBuffer(),
            }))
          );

          await saveSharedPayload({
            title,
            text,
            url: sharedUrl,
            screenshots,
            receivedAt: new Date().toISOString(),
          });
        } catch (err) {
          console.error("Failed to process share_target payload:", err);
        }

        return Response.redirect("/?share_pending=1", 303);
      })()
    );
    return;
  }

  if (event.request.method === "GET" && url.origin === self.location.origin) {
    event.respondWith(
      fetch(event.request).catch(() => caches.match(event.request).then((res) => res || caches.match("/")))
    );
  }
});
