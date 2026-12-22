interface ShieldLogoProps {
  size?: number;
  variant?: 'default' | 'success' | 'empty';
  className?: string;
}

export function ShieldLogo({
  size = 76,
  variant = 'default',
  className = '',
}: ShieldLogoProps) {
  const leftFill = variant === 'empty' ? '#991B1B' : variant === 'success' ? '#1E3A8A' : '#1D4ED8';
  const rightFill = variant === 'empty' ? '#DC2626' : variant === 'success' ? '#2563EB' : '#DC2626';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 80 80"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      {/* Outer navy shield silhouette */}
      <path
        d="M40 4L10 15V37C10 56.2 22.8 72.1 40 76C57.2 72.1 70 56.2 70 37V15L40 4Z"
        fill="#0B1B3D"
      />
      {/* Left faceted shield wing */}
      <path
        d="M40 8.5L14.5 18V37C14.5 53.5 25.3 67.3 40 71.1V8.5Z"
        fill={leftFill}
      />
      {/* Right faceted shield wing */}
      <path
        d="M40 8.5L65.5 18V37C65.5 53.5 54.7 67.3 40 71.1V8.5Z"
        fill={rightFill}
      />
      {/* Subtle top sheen highlight */}
      <path
        d="M40 12L18 20.2V26.5L40 18.2L62 26.5V20.2L40 12Z"
        fill="white"
        fillOpacity="0.16"
      />

      {variant === 'default' && (
        <g>
          {/* Crisp protective lock/bolt core */}
          <path
            d="M32 37V32C32 27.5817 35.5817 24 40 24C44.4183 24 48 27.5817 48 32V37"
            stroke="white"
            strokeWidth="4.5"
            strokeLinecap="round"
          />
          <rect x="27" y="36" width="26" height="20" rx="5" fill="white" />
          <path
            d="M40 42.5V49.5"
            stroke="#0B1B3D"
            strokeWidth="4"
            strokeLinecap="round"
          />
        </g>
      )}

      {variant === 'success' && (
        <path
          d="M27 41L36 50L54 31"
          stroke="white"
          strokeWidth="6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}

      {variant === 'empty' && (
        <path
          d="M29 30L51 52M51 30L29 52"
          stroke="white"
          strokeWidth="6"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}
