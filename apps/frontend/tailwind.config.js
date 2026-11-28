/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      keyframes: {
        'fade-in': { from: { opacity: '0', transform: 'translateY(4px)' }, to: { opacity: '1', transform: 'none' } },
        'slide-in': { from: { opacity: '0', transform: 'translateX(-8px)' }, to: { opacity: '1', transform: 'none' } },
        'toast-in': {
          from: { opacity: '0', transform: 'translateY(12px) scale(.97)' },
          to: { opacity: '1', transform: 'none' },
        },
        pop: {
          '0%': { transform: 'scale(.6)', opacity: '0' },
          '70%': { transform: 'scale(1.08)' },
          '100%': { transform: 'scale(1)', opacity: '1' },
        },
        flash: { '0%': { boxShadow: '0 0 0 0 var(--flash, #38bdf8)' }, '100%': { boxShadow: '0 0 0 8px transparent' } },
        glow: { '0%,100%': { opacity: '1' }, '50%': { opacity: '.55' } },
        shimmer: { from: { backgroundPosition: '-200% 0' }, to: { backgroundPosition: '200% 0' } },
        dash: { to: { strokeDashoffset: '-24' } },
        progress: { from: { width: '0%' }, to: { width: '100%' } },
      },
      animation: {
        'fade-in': 'fade-in .35s ease-out both',
        'slide-in': 'slide-in .3s ease-out both',
        'toast-in': 'toast-in .3s cubic-bezier(.2,.9,.3,1.2) both',
        pop: 'pop .45s cubic-bezier(.2,.9,.3,1.2) both',
        flash: 'flash .9s ease-out',
        glow: 'glow 1.6s ease-in-out infinite',
        shimmer: 'shimmer 1.6s linear infinite',
        dash: 'dash .8s linear infinite',
      },
    },
  },
  plugins: [],
};
