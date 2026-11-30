/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        paper: '#F4F7EB',
        ink: '#0B1324',
        muted: '#5B6474',
        signal: '#1F9D6B',
        sun: '#FFD84D',
        mist: '#FFF3C4',
        line: '#DCE4DA',
        danger: '#C2413A',
        dangerBg: '#FFE7E3',
      },
      boxShadow: {
        hard: '4px 4px 0 #0B1324',
        'hard-sm': '2px 2px 0 #0B1324',
      },
      fontFamily: {
        sans: [
          '-apple-system',
          'BlinkMacSystemFont',
          'SF Pro Text',
          'SF Pro Display',
          'Helvetica Neue',
          'Arial',
          'sans-serif',
        ],
      },
      borderRadius: {
        card: '0px',
      },
      letterSpacing: {
        wide2: '0.18em',
      },
    },
  },
  plugins: [],
};
