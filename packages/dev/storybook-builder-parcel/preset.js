const { Parcel } = require("@parcel/core");
const path = require("path");
const net = require("net");
const { createProxyMiddleware } = require("http-proxy-middleware");
const fs = require("fs");

const PARCEL_PREVIEW_PORT = 3000;
// Bind Parcel and the proxy to IPv4 loopback so readiness checks and HPM agree on Windows.
const PARCEL_PREVIEW_HOST = "127.0.0.1";
const PARCEL_PREVIEW_URL = `http://${PARCEL_PREVIEW_HOST}:${PARCEL_PREVIEW_PORT}/`;

/**
 * Only these requests should hit the Parcel dev server. Everything else must call `next()` so
 * Polka can serve Storybook (manager, /index.json, static dirs, etc.) without waiting on the first
 * Parcel build — otherwise unrelated URLs still match our global middleware and hang until
 * `buildSuccess`.
 */
function shouldProxyToParcel(req) {
  /** @type {string} */
  let p = (req.url || "").split("?")[0];
  if (p === "/" || p === "/index.html") {
    return false;
  }
  if (p === "/index.json" || p === "/project.json") {
    return false;
  }
  if (p.startsWith("/sb-")) {
    return false;
  }
  if (p.startsWith("/iframe.html")) {
    return true;
  }
  if (p === "/preview.js") {
    return true;
  }
  if (p.startsWith("/__parcel")) {
    return true;
  }
  let ext = path.extname(p).toLowerCase();
  return [
    ".js",
    ".mjs",
    ".cjs",
    ".css",
    ".map",
    ".wasm",
    ".json",
    ".svg",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".ico",
    ".woff",
    ".woff2",
    ".ttf",
    ".eot",
    ".avif",
  ].includes(ext);
}

const IFRAME_BUILD_WAIT_MS = 4000;

/**
 * Parcel's dev server starts asynchronously after watch(). Storybook may load the iframe
 * immediately, which proxies here before anything is listening → ECONNREFUSED and a blank canvas.
 * Wait until something accepts TCP connections on the Parcel port.
 */
function waitForParcelDevServer(port, timeoutMs = 300000) {
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolve, reject) => {
    const tryConnect = () => {
      let socket = net.connect({ port, host: PARCEL_PREVIEW_HOST }, () => {
        socket.end();
        resolve();
      });
      socket.on("error", () => {
        socket.destroy();
        if (Date.now() >= deadline) {
          reject(
            new Error(
              `Parcel dev server did not start on port ${port} within ${timeoutMs}ms. ` +
                `Free that port (netstat) or stop other apps using it, then retry.`
            )
          );
        } else {
          setTimeout(tryConnect, 100);
        }
      });
    };
    console.info(
      `[storybook-builder-parcel] Parcel preview not on ${port} yet; waiting (first build can take several minutes)...`
    );
    tryConnect();
  });
}

const { generateIframeModern } = require("./gen-iframe-modern.js");
const { generatePreviewModern } = require("./gen-preview-modern.js");

const generatedEntries = path.join(__dirname, "generated-entries");

exports.start = async function ({ options, router }) {
  let parcel = await createParcel(options, true);
  // Set after parcel.watch(). Storybook listens on 9003 only after start() returns; do not await Parcel before then.
  let parcelListeningPromise;

  router.use(async (req, res, next) => {
    if (!shouldProxyToParcel(req)) {
      return next();
    }

    let pathOnly = (req.url || "").split("?")[0];
    try {
      if (pathOnly.startsWith("/iframe.html")) {
        await Promise.race([
          parcelListeningPromise,
          new Promise((_, reject) => {
            setTimeout(() => reject(new Error("STILL_BUILDING")), IFRAME_BUILD_WAIT_MS);
          }),
        ]);
      } else {
        await parcelListeningPromise;
      }
    } catch (err) {
      if (err && err.message === "STILL_BUILDING" && pathOnly.startsWith("/iframe.html")) {
        res.writeHead(200, {"Content-Type": "text/html; charset=utf-8"});
        res.end(
          "<!DOCTYPE html><html><head><meta http-equiv=\"refresh\" content=\"2\">" +
            "<title>Building preview</title></head><body>" +
            "<p>Compiling Storybook preview… The first run in this repo can take several minutes.</p>" +
            "<p>This page will refresh automatically.</p></body></html>"
        );
        return;
      }
      return next(err);
    }

    let proxy = createProxyMiddleware({
      target: PARCEL_PREVIEW_URL,
      selfHandleResponse: true,
      logLevel: "warn",
      onProxyRes(proxyRes, req, res) {
        // Parcel dev server responds with main HTML page if the file doesn't exist...
        if (
          proxyRes.statusCode === 404 ||
          (proxyRes.headers["content-type"]?.startsWith("text/html") &&
            !req.url.startsWith("/iframe.html"))
        ) {
          return next();
        } else {
          res.statusCode = proxyRes.statusCode;
          for (let header in proxyRes.headers) {
            res.setHeader(header, proxyRes.headers[header]);
          }
          proxyRes.pipe(res);
        }
      },
    });

    // Remove socket/connection temporarily to prevent proxy from subscribing to `close` event and triggering warning.
    let { socket, connection } = req;
    req.socket = null;
    req.connection = null;
    await proxy(req, res, next);
    req.socket = socket;
    req.connection = connection;
  });

  let subscription = await parcel.watch();
  parcelListeningPromise = waitForParcelDevServer(PARCEL_PREVIEW_PORT);
  process.on("SIGINT", async () => {
    await subscription.unsubscribe();
    process.exit();
  });

  return {
    async bail(e) {
      await subscription.unsubscribe();
    },
    stats: {},
    totalTime: 0,
  };
};

exports.build = async function ({ options }) {
  let parcel = await createParcel(options);
  await parcel.run();
};

exports.corePresets = [];
exports.previewPresets = [];
exports.bail = async () => {};

async function createParcel(options, isDev = false) {
  fs.mkdirSync(generatedEntries, { recursive: true });
  fs.writeFileSync(
    path.join(generatedEntries, "iframe.html"),
    await generateIframeModern(options, generatedEntries)
  );
  fs.writeFileSync(
    path.join(generatedEntries, "preview.js"),
    await generatePreviewModern(options, generatedEntries)
  );

  return new Parcel({
    entries: path.join(generatedEntries, "iframe.html"),
    config: path.resolve(options.configDir, ".parcelrc"),
    mode: isDev ? "development" : "production",
    serveOptions: isDev
      ? {
          port: PARCEL_PREVIEW_PORT,
          host: PARCEL_PREVIEW_HOST,
        }
      : null,
    hmrOptions: isDev
      ? {
          port: 3001,
        }
      : null,
    additionalReporters: [
      {
        packageName: "@parcel/reporter-cli",
        resolveFrom: __filename,
      },
    ],
    targets: {
      storybook: {
        distDir: options.outputDir,
        publicUrl: "./",
        engines: {
          browsers: ['last 2 Chrome version', 'last 2 Safari versions', 'last 2 Edge version', 'last 2 Firefox versions']
        }
      }
    }
  });
}
