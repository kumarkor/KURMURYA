import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Kurmurya TeleCloud — Firebase-Style Database & Unlimited Telegram Storage BaaS",
  description:
    "Free Firebase-style JSON Data Store & Unlimited Telegram-backed Cloud File Storage API for Android & Web Apps.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="antialiased selection:bg-[#00E5FF] selection:text-[#070512]">
        {children}
      </body>
    </html>
  );
}
