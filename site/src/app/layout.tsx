import type { Metadata, Viewport } from "next";
import { Bricolage_Grotesque, Plus_Jakarta_Sans, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { Navbar } from "@/components/Navbar";
import { Footer } from "@/components/Footer";
import { Analytics } from "@vercel/analytics/next";

const bricolage = Bricolage_Grotesque({
  subsets: ["latin"],
  variable: "--font-bricolage",
  display: "swap",
  weight: ["500", "600", "700", "800"],
});

const jakarta = Plus_Jakarta_Sans({
  subsets: ["latin"],
  variable: "--font-jakarta",
  display: "swap",
  weight: ["400", "500", "600", "700"],
});

const jetbrains = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jetbrains",
  display: "swap",
  weight: ["400", "500", "600"],
});

export const viewport: Viewport = {
  themeColor: "#F7EFE0",
  width: "device-width",
  initialScale: 1,
};

export const metadata: Metadata = {
  metadataBase: new URL("https://x-harness.dev"),
  title: {
    default: "x-harness — Let your AI coding terminals talk to each other",
    template: "%s — x-harness",
  },
  description:
    "Zero-dependency local runtime for cross-harness messaging, shared project memory, and once-only handoffs across Claude Code, Antigravity (agy), Codex, OpenCode, and Cursor.",
  keywords: [
    "x-harness",
    "cross-harness",
    "Claude Code",
    "Antigravity",
    "Codex",
    "OpenCode",
    "Cursor",
    "MCP",
    "Model Context Protocol",
    "multi-agent",
    "AI coding agents",
    "shared memory",
    "SQLite WAL",
  ],
  authors: [{ name: "Dupe", url: "https://dupe.com" }],
  creator: "Dupe",
  publisher: "Dupe",
  alternates: {
    canonical: "https://x-harness.dev",
  },
  icons: {
    icon: [
      { url: "/x-harness.svg", type: "image/svg+xml" },
      { url: "/x-harness.png", type: "image/png", sizes: "1024x1024" },
    ],
    apple: [{ url: "/x-harness.png", sizes: "1024x1024" }],
  },
  openGraph: {
    type: "website",
    url: "https://x-harness.dev",
    siteName: "x-harness",
    title: "x-harness — Let your AI coding terminals talk to each other",
    description:
      "Hands-free messaging, shared MEMORY.md, and unified handoffs across Claude Code, Antigravity, Codex, OpenCode, and Cursor. Local SQLite WAL, zero dependencies.",
    locale: "en_US",
  },
  twitter: {
    card: "summary_large_image",
    title: "x-harness — Cross-harness bus for AI coding terminals",
    description:
      "Let Claude Code, Antigravity, Codex, OpenCode, and Cursor talk to each other and share memory — hands-free, local-only, zero dependencies.",
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-snippet": -1,
      "max-image-preview": "large",
      "max-video-preview": -1,
    },
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${bricolage.variable} ${jakarta.variable} ${jetbrains.variable}`}
    >
      <body className="min-h-screen flex flex-col bg-paper text-ink selection:bg-vermilion/20 selection:text-ink">
        <Navbar />
        <main className="flex-1">{children}</main>
        <Footer />
        <Analytics />
      </body>
    </html>
  );
}
