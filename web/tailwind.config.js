/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        industrial: {
          bg: '#0f1419',
          surface: '#161c24',
          elevated: '#1e2631',
          border: '#2a3441',
          hover: '#252f3d',
        },
      },
    },
  },
  plugins: [],
};
