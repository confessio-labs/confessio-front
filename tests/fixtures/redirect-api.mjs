// Loaded into a spawned `next start` with `node --import`. The app hardcodes
// its API base (src/utils.ts), so this is how a test feeds server-side renders
// data it controls. Installed before Next patches fetch, so Next's own fetch
// wrapper ends up calling this one.
const API = "https://confessio.fr/front/api";
const target = process.env.STUB_API_URL;

if (target) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input.url ?? String(input);
    return url.startsWith(API)
      ? realFetch(target + url.slice(API.length), init)
      : realFetch(input, init);
  };
}
