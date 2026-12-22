export function SpiderDecor({ variant = 'ambient' }: { variant?: 'hero' | 'ambient' }) {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none select-none fixed inset-0 z-0 overflow-hidden bg-[#07122A]"
    >
      {/* Full-bleed edge-faded Spider-Man artwork — zero boxes, zero hard edges */}
      <div
        className={`absolute inset-0 flex ${
          variant === 'hero' ? 'items-center justify-center lg:justify-start' : 'items-center justify-center'
        }`}
      >
        <img
          src="/src/assets/images/spider_hero_art_1797930751663.jpg"
          alt=""
          referrerPolicy="no-referrer"
          className={
            variant === 'hero'
              ? 'w-[125%] max-w-none sm:w-[95%] lg:w-[68%] h-[105%] object-cover object-top opacity-40 lg:opacity-65 lg:-translate-x-10'
              : 'w-full h-full object-cover object-top opacity-28'
          }
          style={{
            WebkitMaskImage:
              'radial-gradient(ellipse 68% 68% at 50% 45%, black 35%, transparent 96%)',
            maskImage:
              'radial-gradient(ellipse 68% 68% at 50% 45%, black 35%, transparent 96%)',
          }}
          onError={(e) => {
            e.currentTarget.style.display = 'none';
          }}
        />
      </div>

      {/* Subtle architectural dark-navy vignette ensuring crystal-clear text & card contrast */}
      <div
        className="absolute inset-0"
        style={{
          background:
            'radial-gradient(ellipse 70% 60% at 22% 40%, rgba(29, 78, 216, 0.22), transparent 65%), radial-gradient(ellipse 65% 55% at 85% 80%, rgba(220, 38, 38, 0.20), transparent 65%), linear-gradient(180deg, rgba(7, 18, 42, 0.55) 0%, rgba(7, 18, 42, 0.25) 45%, rgba(7, 18, 42, 0.78) 100%)',
        }}
      />

      {/* Crisp luminous corner silk lines (subtle, architectural, non-cluttered) */}
      <svg
        viewBox="0 0 360 360"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="absolute top-0 right-0 w-56 sm:w-80 lg:w-96 h-auto opacity-30"
      >
        <g strokeWidth="1.2" strokeLinecap="round">
          <line x1="360" y1="0" x2="20" y2="55" stroke="#60A5FA" strokeOpacity="0.6" />
          <line x1="360" y1="0" x2="65" y2="145" stroke="#93C5FD" strokeOpacity="0.45" />
          <line x1="360" y1="0" x2="145" y2="235" stroke="#F87171" strokeOpacity="0.55" />
          <line x1="360" y1="0" x2="245" y2="305" stroke="#60A5FA" strokeOpacity="0.4" />
          <line x1="360" y1="0" x2="320" y2="345" stroke="#93C5FD" strokeOpacity="0.3" />
          <path d="M270 15Q282 42 300 60Q318 78 345 92" stroke="#60A5FA" strokeOpacity="0.5" />
          <path d="M180 28Q204 82 240 120Q276 158 330 185" stroke="#F87171" strokeOpacity="0.5" />
          <path d="M90 42Q126 125 180 180Q234 235 316 278" stroke="#60A5FA" strokeOpacity="0.4" />
        </g>
      </svg>

      {/* Matching bottom-left luminous silk web arc */}
      <svg
        viewBox="0 0 360 280"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="absolute bottom-0 left-0 w-56 sm:w-80 lg:w-96 h-auto opacity-30"
      >
        <g strokeWidth="1.2" strokeLinecap="round">
          <line x1="0" y1="280" x2="320" y2="235" stroke="#F87171" strokeOpacity="0.55" />
          <line x1="0" y1="280" x2="260" y2="145" stroke="#60A5FA" strokeOpacity="0.5" />
          <line x1="0" y1="280" x2="155" y2="65" stroke="#F87171" strokeOpacity="0.45" />
          <line x1="0" y1="280" x2="45" y2="20" stroke="#93C5FD" strokeOpacity="0.35" />
          <path d="M15 215Q45 218 68 236Q90 254 96 276" stroke="#60A5FA" strokeOpacity="0.45" />
          <path d="M30 148Q92 156 138 192Q182 228 196 270" stroke="#F87171" strokeOpacity="0.5" />
          <path d="M44 76Q140 94 208 148Q274 202 296 264" stroke="#60A5FA" strokeOpacity="0.4" />
        </g>
      </svg>
    </div>
  );
}
