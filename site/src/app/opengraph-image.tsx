import { ImageResponse } from "next/og";

export const runtime = "edge";
export const alt =
  "x-harness — Let your AI coding terminals talk to each other";
export const size = {
  width: 1200,
  height: 630,
};
export const contentType = "image/png";

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          height: "100%",
          width: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          backgroundColor: "#F7EFE0",
          padding: "56px 64px",
          fontFamily: "sans-serif",
          border: "14px solid #141413",
        }}
      >
        {/* Top bar */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "16px",
            }}
          >
            <div
              style={{
                width: "48px",
                height: "48px",
                borderRadius: "12px",
                backgroundColor: "#E64827",
                border: "3px solid #141413",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "#F6E8CC",
                fontSize: "28px",
                fontWeight: 800,
              }}
            >
              ×
            </div>
            <span
              style={{
                fontSize: "34px",
                fontWeight: 800,
                color: "#141413",
                letterSpacing: "-0.03em",
              }}
            >
              x-harness
            </span>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
              backgroundColor: "#141413",
              color: "#F6E8CC",
              padding: "10px 20px",
              borderRadius: "999px",
              fontSize: "18px",
              fontWeight: 600,
            }}
          >
            <span style={{ color: "#F4BC4E" }}>0 deps</span>
            <span>•</span>
            <span>Local SQLite WAL</span>
            <span>•</span>
            <span>MIT</span>
          </div>
        </div>

        {/* Center Headline */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "20px",
            maxWidth: "960px",
          }}
        >
          <div
            style={{
              fontSize: "64px",
              fontWeight: 800,
              lineHeight: 1.05,
              letterSpacing: "-0.03em",
              color: "#141413",
            }}
          >
            Let your AI coding terminals{" "}
            <span style={{ color: "#E64827" }}>talk to each other.</span>
          </div>
          <div
            style={{
              fontSize: "26px",
              lineHeight: 1.4,
              color: "#524D45",
            }}
          >
            Hands-free messaging, shared MEMORY.md, and unified handoffs across
            Claude Code, Antigravity, Codex, OpenCode, and Cursor.
          </div>
        </div>

        {/* Bottom strip */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            borderTop: "2px solid rgba(20, 20, 19, 0.16)",
            paddingTop: "24px",
            fontSize: "20px",
            color: "#524D45",
          }}
        >
          <span style={{ fontWeight: 700, color: "#141413" }}>
            x-harness.dev
          </span>
          <span>Built by Dupe • Node ≥ 22.5 / Bun ≥ 1.1</span>
        </div>
      </div>
    ),
    { ...size }
  );
}
