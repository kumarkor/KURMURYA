import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
    "./lib/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        neonBg: "#070512",
        neonCard: "#130D2B",
        neonBorder: "#3E2E78",
        neonCyan: "#00E5FF",
        neonPink: "#FF24A6",
      },
      boxShadow: {
        cyanGlow: "0 0 24px rgba(0, 229, 255, 0.25)",
        pinkGlow: "0 0 24px rgba(255, 36, 166, 0.25)",
      },
    },
  },
  plugins: [],
};
export default config;
