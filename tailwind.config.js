/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        "surface-tint": "#005bc1",
        "secondary-container": "#e0dfe4",
        "tertiary": "#5a5c60",
        "primary": "#0058bc",
        "background": "#f9f9fe",
        "on-surface": "#1a1c1f",
        "surface-container-lowest": "#ffffff",
        "outline": "#717786",
        "primary-container": "#0070eb",
        "on-primary-container": "#fefcff"
      },
      fontFamily: {
        body: ["Inter", "-apple-system", "BlinkMacSystemFont", "SF Pro Display", "sans-serif"],
        mono: ["Space Grotesk", "JetBrains Mono", "SF Mono", "monospace"]
      }
    },
  },
  plugins: [],
}
