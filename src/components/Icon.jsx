import { HugeiconsIcon } from '@hugeicons/react';

export default function Icon({ icon, size = 16, strokeWidth = 1.8, className = '', ...rest }) {
  return (
    <HugeiconsIcon
      icon={icon}
      size={size}
      strokeWidth={strokeWidth}
      className={`icon ${className}`.trim()}
      aria-hidden="true"
      {...rest}
    />
  );
}
