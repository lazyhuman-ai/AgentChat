interface AvatarProps {
  color: string;
  label: string;
  size?: "sm" | "md" | "lg";
}

export function Avatar({ color, label, size = "md" }: AvatarProps) {
  return (
    <span
      className={`avatar avatar-${size}`}
      style={{ backgroundColor: color }}
    >
      {label}
    </span>
  );
}

