import { useRpc } from "@getpaseo/plugin/client";
import { HtmlFrame, type HtmlFrameErrorEvent, Markdown } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Modal, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  imageReadRpc,
  inlineImages,
  localImagePaths,
  mermaidAsVisuals,
  splitVisuals,
  VISUAL_ORIGINS,
} from "../shared/visuals";
import type { PressState } from "./controls";
import type { Theme } from "./doc-ask-panel";
import { watchShown } from "./web";

/**
 * An explanation with its visual aids: Markdown (tables, web images) drawn by Paseo, ```svg,
 * ```html and ```mermaid blocks drawn in a sandboxed frame, and images on local paths read
 * through the daemon. `bases` are the folders a relative image path is tried against, in order.
 */
export function RichMarkdown({ text, theme, bases }: { text: string; theme: Theme; bases: readonly string[] }) {
  const withImages = useLocalImages(text, bases);
  const c = theme.colors;
  const segments = useMemo(
    () =>
      splitVisuals(
        mermaidAsVisuals(withImages, {
          foreground: c.foreground,
          muted: c.foregroundMuted,
          // The card behind the frame is surface1 with a faint border; nodes need to stand out.
          border: c.foregroundMuted,
          surface: c.surface0,
        }),
      ),
    [withImages, c.foreground, c.foregroundMuted, c.surface0],
  );
  return (
    <>
      {segments.map((segment, i) =>
        segment.kind === "markdown" ? (
          <Markdown key={i}>{segment.text}</Markdown>
        ) : (
          <VisualFrame key={i} kind={segment.kind} code={segment.code} theme={theme} />
        ),
      )}
    </>
  );
}

/** The origins a visual aid may load from and fetch; nothing else is reachable. */
const VISUAL_CSP = { resourceDomains: [...VISUAL_ORIGINS], connectDomains: [...VISUAL_ORIGINS] };

/** Theme colors as the CSS variables a visual aid uses. */
function frameRoot(theme: Theme): string {
  const c = theme.colors;
  return `:root{--fg:${c.foreground};--muted:${c.foregroundMuted};--accent:${c.accent};--border:${c.border};--surface:${c.surface1};--bg:${c.surface0};color-scheme:light dark}`;
}

const FRAME_FONT = `13px/1.5 system-ui,-apple-system,"Segoe UI","Malgun Gothic",sans-serif`;

/** The page a visual aid runs in, shrunk to the width of the note. */
function frameHtml(code: string, theme: Theme): string {
  return `<style>
${frameRoot(theme)}
html,body{margin:0;padding:0;background:transparent;color:var(--fg);font:${FRAME_FONT}}
svg{max-width:100%;height:auto;display:block;margin:0 auto}
canvas,img,video{max-width:100%}
</style>${code}`;
}

/**
 * The enlarged view's page: each top-level SVG at the size of its viewBox instead of shrunk to
 * the width (Mermaid draws its diagrams to fit), and the page scrolls both ways.
 */
function fullFrameHtml(code: string, theme: Theme): string {
  const style = `<style>
${frameRoot(theme)}
html,body{margin:0;background:transparent;color:var(--fg);font:${FRAME_FONT}}
body{padding:24px;box-sizing:border-box;width:max-content;min-width:100%}
svg{display:block;margin:0 auto}
</style>`;
  // Mermaid draws after load, so diagrams are sized as they appear.
  const natural = `<script>(function(){function fit(){document.querySelectorAll("svg").forEach(function(s){if(s.getAttribute("data-natural")||(s.parentElement&&s.parentElement.closest("svg")))return;var b=s.viewBox&&s.viewBox.baseVal;if(!b||!b.width||!b.height)return;s.setAttribute("data-natural","1");s.style.maxWidth="none";s.setAttribute("width",String(b.width));s.setAttribute("height",String(b.height));});}
new MutationObserver(fit).observe(document.documentElement,{childList:true,subtree:true});addEventListener("load",fit);fit();})();</script>`;
  return `${style}${code}${natural}`;
}

function reportFrameError(event: HtmlFrameErrorEvent): void {
  console.warn("[doc-ask] Visual aid:", event.type, event.message);
}

/**
 * A ```svg or ```html visual aid in Paseo's sandboxed frame: its scripts run, but it reaches
 * only `VISUAL_ORIGINS`. It takes the height of its content, and a button shows it at its
 * original size over the whole window.
 */
function VisualFrame({ kind, code, theme }: { kind: "svg" | "html"; code: string; theme: Theme }) {
  const host = useRef<View>(null);
  // On the web the page loads once the frame first comes on screen: a WebGL page started off
  // screen may never draw, and visuals far down a long note cost nothing until reached.
  const [active, setActive] = useState(Platform.OS !== "web");
  useEffect(() => {
    if (active) return;
    return watchShown(host.current, (shown) => {
      if (shown) setActive(true);
    });
  }, [active]);
  const [full, setFull] = useState(false);
  const html = useMemo(() => frameHtml(code, theme), [code, theme]);
  const fullHtml = useMemo(() => (full ? fullFrameHtml(code, theme) : ""), [full, code, theme]);
  const c = theme.colors;
  const close = () => setFull(false);
  return (
    <View ref={host} style={{ marginVertical: 6 }}>
      <HtmlFrame
        html={html}
        csp={VISUAL_CSP}
        active={active}
        autoHeight={{ min: 40, max: 560 }}
        height={kind === "svg" ? 160 : 240}
        onError={reportFrameError}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="원본 크기로 보기"
        onPress={() => setFull(true)}
        style={({ hovered }: PressState) => ({
          position: "absolute",
          top: 4,
          right: 4,
          width: 24,
          height: 24,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface2,
          alignItems: "center",
          justifyContent: "center",
          opacity: hovered ? 1 : 0.55,
        })}
      >
        <Text style={{ color: c.foreground, fontSize: 14, lineHeight: 16 }}>⤢</Text>
      </Pressable>
      <Modal visible={full} transparent animationType="fade" onRequestClose={close}>
        <View style={{ flex: 1, padding: 24, backgroundColor: "rgba(0,0,0,0.55)" }}>
          <Pressable accessibilityLabel="닫기" onPress={close} style={StyleSheet.absoluteFill} />
          <View
            style={{
              flex: 1,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface0,
              overflow: "hidden",
            }}
          >
            {full ? <HtmlFrame html={fullHtml} csp={VISUAL_CSP} fill scrollEnabled onError={reportFrameError} /> : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="닫기 (Esc)"
              onPress={close}
              style={{
                position: "absolute",
                top: 8,
                right: 8,
                width: 28,
                height: 28,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface2,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: c.foreground, fontSize: 14 }}>✕</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
}

/**
 * `text` with images on local paths turned into URLs once the daemon has read them. On the web
 * they are blob: URLs, not the data URLs the daemon sends: Paseo's web Markdown parser copies
 * its text onto a small WASM stack, and a long data URL overflows it and leaves every Markdown
 * view in the app showing raw text until a reload.
 */
export function useLocalImages(text: string, bases: readonly string[]): string {
  const read = useRpc(imageReadRpc);
  const paths = useMemo(() => localImagePaths(text), [text]);
  const key = paths.length > 0 ? JSON.stringify([bases, paths]) : null;
  const [urls, setUrls] = useState<{ key: string; map: Map<string, string> } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    const created: string[] = [];
    const revoke = () => created.splice(0).forEach((url) => URL.revokeObjectURL(url));
    const load = async (path: string) => {
      const { url } = await read({ path, bases: [...bases] });
      if (!url || Platform.OS !== "web") return url;
      const blobUrl = URL.createObjectURL(await (await fetch(url)).blob());
      created.push(blobUrl);
      return blobUrl;
    };
    Promise.all(paths.map((path) => load(path).catch(() => null))).then((results) => {
      // Cleanup already ran: drop what finished after it.
      if (!live) return revoke();
      const map = new Map<string, string>();
      results.forEach((url, i) => {
        if (url) map.set(paths[i]!, url);
      });
      setUrls({ key, map });
    });
    return () => {
      live = false;
      revoke();
    };
    // `key` covers bases and paths.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, read]);
  return urls && urls.key === key ? inlineImages(text, urls.map) : text;
}
