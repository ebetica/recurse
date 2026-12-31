// Frame policy and document-local IDs shared by document previews.
// Relay sandbox keys after page handlers; keep editing/modified keys native.
import {
  isNativeActivationKey,
  isTextEditorTarget,
} from "../../src/shared/keyboard_target.js";

const PREVIEW_KEY_RELAY = `<script id="recurse-pane-keys">(()=>{
  if(parent===window)return;
  const textEntry=${isTextEditorTarget.toString()};
  const nativeActivation=${isNativeActivationKey.toString()};
  addEventListener('keydown',(event)=>{
    if(event.ctrlKey||event.metaKey||event.altKey||(event.shiftKey&&!['G','P','H','J','K','L'].includes(event.key))||event.isComposing||event.keyCode===229||(event.repeat&&!['j','k','d','u'].includes(event.key)))return;
    if(event.composedPath().some(textEntry)||nativeActivation(event.key,event.target))return;
    setTimeout(()=>{
      if(!event.defaultPrevented)parent.postMessage({recurseArtifactKey:event.key},'*');
    },0);
  },true);
  addEventListener('message',(event)=>{
    if(event.source!==parent)return;
    const action=event.data?.recursePaneScroll;
    if(action==='top'||action==='bottom')window.scrollTo(0,action==='top'?0:document.documentElement.scrollHeight);
    else if(['next','previous','half-down','half-up'].includes(action))window.scrollBy(0,action==='next'?40:action==='previous'?-40:innerHeight*(action==='half-down'?0.5:-0.5));
  });
})()</script>`;

let frameDescriptionSequence = 0;

export function nextArtifactFrameDescriptionId(): string {
  frameDescriptionSequence += 1;
  return `artifact-frame-description-${frameDescriptionSequence}`;
}

// Opaque-origin sandbox CSP blocks network, navigation and embedding.
export const URL_ATTRIBUTES = new Set([
  "action",
  "archive",
  "attributionsrc",
  "background",
  "cite",
  "classid",
  "codebase",
  "data",
  "dynsrc",
  "formaction",
  "href",
  "imagesrcset",
  "longdesc",
  "lowsrc",
  "manifest",
  "ping",
  "poster",
  "profile",
  "src",
  "srcdoc",
  "srcset",
  "usemap",
  "xlink:href",
]);

const STATIC_EMBED_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src 'none'; media-src 'none'; connect-src 'none'; font-src 'none'; " +
  "frame-src 'none'; child-src 'none'; object-src 'none'; worker-src 'none'; " +
  "base-uri 'none'; form-action 'none'; navigate-to 'none'";

export function htmlPreviewSrcdoc(
  source: string,
  options?: { scripts: false; embeddedImages: true },
): string {
  const policy = options
    ? STATIC_EMBED_CSP.replace(
        "script-src 'unsafe-inline'",
        "script-src 'none'",
      )
        .replace("img-src 'none'", "img-src data:")
        .replace("; navigate-to 'none'", "")
    : STATIC_EMBED_CSP;
  // Invariant: This CSP is the first parsed element; a document cannot weaken
  // it.
  return (
    `<meta http-equiv="Content-Security-Policy" content="${policy}">` +
    `<meta name="color-scheme" content="dark light">` +
    `<style>html,body{margin:0;max-width:100%;overflow-wrap:anywhere}` +
    `body{box-sizing:border-box;padding:8px;font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}` + // font-check: allow Artifact document text, not UI; space-check: allow no theme tokens in the iframe
    `pre,table{display:block;max-width:100%;overflow:auto}</style>` +
    (options ? "" : PREVIEW_KEY_RELAY) +
    source
  );
}
