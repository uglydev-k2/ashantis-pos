import type { Metadata, Viewport } from "next";
import { Figtree, Newsreader } from "next/font/google";
import "./globals.css";

const figtree = Figtree({ subsets: ["latin"], variable: "--font-figtree", display: "swap" });
const newsreader = Newsreader({ subsets: ["latin"], variable: "--font-newsreader", display: "swap" });

export const metadata: Metadata = {
  title: "Ashanti's Kitchenware till",
  description: "Sales and stock for Ashanti's Kitchenware, Accra.",
  applicationName: "Ashanti's till",
  appleWebApp: { capable: true, title: "Ashanti's till", statusBarStyle: "default" },
  icons: { icon: "/icons/icon-192.png", apple: "/icons/apple-touch-icon.png" },
};

export const viewport: Viewport = {
  themeColor: "#f6f1ea",
  colorScheme: "light",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en-GH" className={`h-full ${figtree.variable} ${newsreader.variable}`}>
      <body className="min-h-full">{children}</body>
    </html>
  );
}
