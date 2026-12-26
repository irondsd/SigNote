function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`);
}

/**
 * Shown when neither the hosted app nor the copy its service worker keeps can be
 * loaded, as on a first start without a network. Without this a failed load leaves
 * an empty dark window.
 *
 * Static on purpose, apart from retrying by itself once the network returns.
 */
export function offlinePageUrl(retryUrl: string): string {
  const retryHref = escapeHtml(retryUrl);
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>SigNote</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #09090b; color: #fafafa;
    font: 15px/1.6 system-ui, sans-serif; text-align: center; }
  h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
  p { margin: 0 0 24px; color: #a1a1aa; }
  a { display: inline-block; padding: 9px 20px; border-radius: 10px; background: #dc7702; color: #fff;
    font-weight: 500; text-decoration: none; }
  a:focus-visible { outline: 2px solid #fafafa; outline-offset: 3px; }
</style>
</head>
<body>
<main>
<h1>Can’t reach SigNote</h1>
<p>Check your internet connection and try again.</p>
<a id="retry" href="${retryHref}">Try again</a>
</main>
<script>addEventListener('online', () => document.getElementById('retry').click());</script>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
