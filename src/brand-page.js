/**
 * The Cora brand for the pages people outside the panel see: shared links, their
 * file browser and viewer, sent and requested secrets. Paper, navy ink and one
 * cobalt action color, Unbounded for titles and Schibsted Grotesk for text, the
 * halftone planet as the mark (DESIGN.md › Brand). The fonts are served by Cora
 * itself at /_cora/fonts/, so these pages load nothing from elsewhere.
 */
import { readFileSync } from "node:fs";

const web = (file) => new URL(`../web/${file}`, import.meta.url);

/** The font files, by the path they are served at on the instance and on every share host. */
export const BRAND_FONTS = {
  "/_cora/fonts/unbounded-600.woff2": readFileSync(web("fonts/unbounded-600.woff2")),
  "/_cora/fonts/schibsted-grotesk.woff2": readFileSync(web("fonts/schibsted-grotesk.woff2")),
};

/** The tab icon: the same planet as the panel's favicon. */
export const BRAND_ICON = readFileSync(web("favicon.svg"), "utf8");

const PLANET = readFileSync(web("cora-mark.svg"), "utf8").replace(/\s*role="img"\s*aria-label="Cora"/, "");

/** The planet as an inline mark, on its white tile. */
export const brandMark = (className = "mark") => PLANET.replace("<svg ", `<svg class="${className}" aria-hidden="true" focusable="false" `);

const RANGE = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";

/** Fonts and tokens: the Cora theme of the panel (web/styles.css › :root). */
export const BRAND_BASE = `@font-face{font-family:"Unbounded";font-style:normal;font-weight:600;font-display:swap;src:url(/_cora/fonts/unbounded-600.woff2) format("woff2");unicode-range:${RANGE}}
@font-face{font-family:"Schibsted Grotesk";font-style:normal;font-weight:400 700;font-display:swap;src:url(/_cora/fonts/schibsted-grotesk.woff2) format("woff2");unicode-range:${RANGE}}
:root{color-scheme:light;--bg:#fbfaf6;--panel:#ffffff;--panel-2:#f5f3ec;--well:#f3f1ea;--line:#e4e1d6;--line-strong:#cfd4e0;--text:#0f1a3d;--text-soft:#2b3556;--muted:#4a5270;--faint:#858aa0;--accent:#264cd6;--accent-strong:#022782;--on-accent:#ffffff;--glow:rgb(38 76 214 / .32);--accent-line:rgb(38 76 214 / .38);--wash:rgb(38 76 214 / .08);--err-text:#b3361f;--err-soft:#fff1ee;--err-line:rgb(200 64 44 / .3);--ok-text:#24764a;--kind-pdf:#c8402c;--kind-media:#2e9d5a;--kind-doc:#2f6fb7;--shade:rgb(26 31 54 / .42);--shadow:0 1px 0 #ffffff inset,0 14px 34px -22px var(--shade);--r-sm:6px;--r-md:10px;--r-lg:16px;--display:"Unbounded","Helvetica Neue",Arial,sans-serif;--body:"Schibsted Grotesk","Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:0;background:var(--bg);color:var(--text);font:400 15px/1.55 var(--body)}`;

/**
 * The centered card of the short pages (a password to type, a link that is gone, a
 * secret to open or to give): mark, title, one line, the form; on a phone it fills the width.
 */
export const BRAND_CARD = `${BRAND_BASE}
body{min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:max(32px,env(safe-area-inset-top)) 16px max(32px,env(safe-area-inset-bottom));background:radial-gradient(560px 400px at 50% 18%,rgb(38 76 214 / .11),transparent 70%),var(--bg)}
main{width:100%;max-width:440px;padding:32px 28px 28px;background:var(--panel);border:1px solid var(--line);border-radius:var(--r-lg);box-shadow:var(--shadow)}
.mark{display:block;width:56px;height:56px;margin:0 0 22px;border-radius:14px;box-shadow:0 0 0 1px var(--line),0 12px 28px -14px var(--shade)}
h1{margin:0 0 8px;font:600 24px/1.2 var(--display);letter-spacing:-.03em;overflow-wrap:anywhere}p{margin:0 0 20px;color:var(--muted)}p:last-child{margin-bottom:0}b{color:var(--text);font-weight:600}
a{color:var(--accent)}form{display:grid;gap:10px}
label{display:block;color:var(--muted);font:600 12.5px/1.2 var(--body)}
input,textarea{width:100%;border:1px solid var(--line);border-radius:var(--r-md);background:var(--well);color:var(--text);outline:none;transition:border-color .15s,box-shadow .15s}
input{height:50px;padding:0 14px;font:400 16px/1.5 var(--body)}textarea{min-height:120px;padding:12px 14px;font:400 14px/1.5 var(--mono);resize:vertical}
input:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--glow);background:var(--panel)}
button,.button,.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:50px;padding:0 18px;border:1px solid var(--accent);border-radius:var(--r-md);background:var(--accent);color:var(--on-accent);font:600 14px/1 var(--body);text-decoration:none;cursor:pointer;box-shadow:0 0 20px -6px var(--glow);transition:background .15s,transform .1s}
button,.button{width:100%}button:hover,.button:hover,.btn:hover{background:var(--accent-strong);border-color:var(--accent-strong)}button:active,.button:active,.btn:active{transform:translateY(1px)}
button:focus-visible,.button:focus-visible,.btn:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button.ghost{background:var(--panel-2);color:var(--text);border-color:var(--line);box-shadow:none}button.ghost:hover{border-color:var(--line-strong);background:var(--panel-2)}
.alert{margin:0 0 14px;padding:10px 12px;border:1px solid var(--err-line);border-radius:var(--r-md);background:var(--err-soft);color:var(--err-text);font-size:14px}
small{display:block;margin-top:14px;color:var(--faint);font-size:12.5px}[hidden]{display:none!important}
@media (max-width:480px){main{padding:26px 20px 22px}h1{font-size:21px}}`;
