import type { Metadata } from "next";
import localFont from "next/font/local";
import { Nav } from "@/components/Nav";
import "./globals.css";

// Arquivos locais: o build da imagem não alcança fonts.googleapis.com.
const display = localFont({
  src: "../fonts/Fraunces-Variable.woff2",
  variable: "--font-display",
  weight: "100 900",
});

const ui = localFont({
  src: "../fonts/InstrumentSans-Variable.woff2",
  variable: "--font-ui",
  weight: "400 700",
});

const mono = localFont({
  src: [
    {
      path: "../fonts/IBMPlexMono-Regular.woff2",
      weight: "400",
      style: "normal",
    },
    {
      path: "../fonts/IBMPlexMono-Medium.woff2",
      weight: "500",
      style: "normal",
    },
  ],
  variable: "--font-mono",
});

export const metadata: Metadata = {
  title: "Minhas NFS-e",
  description:
    "Ferramenta pessoal (vibe coded) para emitir NFS-e Nacional com templates e api (podem ser usadas via n8n)",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="pt-BR"
      className={`${display.variable} ${ui.variable} ${mono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <Nav />
        <main className="container flex-1 py-8">{children}</main>
      </body>
    </html>
  );
}
