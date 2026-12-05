import { useState } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";

/**
 * Sizes the frame to its content and fits a message wider than the frame (a 600px newsletter
 * table) by zooming it out. The frame's width comes from the app: Android widens the page's own
 * viewport to its content, so the page can't tell it overflows. Injected by the app, the script
 * runs outside the page's own policy, which forbids every script of the message (see html.ts).
 */
const fit = (width: number) => `(function () {
  var post = function () {
    window.ReactNativeWebView.postMessage(String(Math.ceil(document.documentElement.scrollHeight)));
  };
  var zoom = function () {
    var body = document.body;
    if (!body) return;
    body.style.zoom = "";
    var wide = document.documentElement.scrollWidth, frame = ${width};
    if (wide > frame + 1) body.style.zoom = String(frame / wide);
    post();
  };
  zoom();
  window.addEventListener("load", zoom);
  if (window.ResizeObserver) new ResizeObserver(post).observe(document.documentElement);
})();
true;`;

/** Links the app opens itself; anything else (an anchor in the message) stays in the frame. */
const OUTSIDE = /^(https?|mailto|tel):/i;

/** A prepared message document in a WebView that opens nothing itself: links go to `onLink`. */
export function HtmlFrame({ document, title, onLink }: { document: string; title: string; onLink: (href: string) => void }) {
  const [height, setHeight] = useState(80);
  const [width, setWidth] = useState(0);
  if (!width)
    return <View style={{ height }} onLayout={(e) => setWidth(Math.floor(e.nativeEvent.layout.width))} />;
  return (
    <WebView
      key={width}
      accessibilityLabel={title}
      originWhitelist={["*"]}
      source={{ html: document }}
      injectedJavaScript={fit(width)}
      onMessage={(e) => {
        const next = Number(e.nativeEvent.data);
        if (next > 0) setHeight(Math.min(next, 50_000));
      }}
      onShouldStartLoadWithRequest={(request) => {
        if (!OUTSIDE.test(request.url)) return true;
        onLink(request.url);
        return false;
      }}
      setSupportMultipleWindows={false}
      javaScriptCanOpenWindowsAutomatically={false}
      allowFileAccess={false}
      allowsLinkPreview={false}
      incognito
      cacheEnabled={false}
      scrollEnabled={false}
      style={{ height, backgroundColor: "#fff" }}
      onLayout={(e) => {
        const next = Math.floor(e.nativeEvent.layout.width);
        if (Math.abs(next - width) > 1) setWidth(next);
      }}
    />
  );
}
