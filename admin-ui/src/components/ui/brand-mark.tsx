import * as React from "react";
import { cn } from "@/lib/utils";

export interface BrandMarkProps {
  size?: "sm" | "md" | "lg";
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<BrandMarkProps["size"]>, string> = {
  sm: "h-8 w-8",
  md: "h-10 w-10",
  lg: "h-11 w-11",
};

/**
 * QQBot 定制几何品牌图标：
 * 深墨渐变圆角底座 + 几何「Q」环形轮廓 + 蓝靛渐变气泡尾 + 中心 AI 四角星芒
 */
export function BrandMark({ size = "sm", className }: BrandMarkProps) {
  const uid = React.useId().replace(/:/g, "");
  const bgId = `qb-bg-${uid}`;
  const glowId = `qb-glow-${uid}`;
  const strokeGradId = `qb-tail-${uid}`;
  const starGradId = `qb-star-${uid}`;

  return (
    <svg
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={cn("shrink-0 select-none drop-shadow-xs", SIZE_CLASSES[size], className)}
    >
      <defs>
        <linearGradient id={bgId} x1="4" y1="2" x2="32" y2="34" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1e2433" />
          <stop offset="100%" stopColor="#0f1219" />
        </linearGradient>
        <radialGradient
          id={glowId}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(9 8) rotate(45) scale(24)"
        >
          <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.32" />
          <stop offset="100%" stopColor="#3b82f6" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={strokeGradId} x1="20" y1="20" x2="27.5" y2="27.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#60a5fa" />
          <stop offset="100%" stopColor="#818cf8" />
        </linearGradient>
        <linearGradient id={starGradId} x1="14" y1="14" x2="21" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#bfdbfe" />
          <stop offset="100%" stopColor="#60a5fa" />
        </linearGradient>
      </defs>

      <rect x="0.75" y="0.75" width="34.5" height="34.5" rx="9.5" fill={`url(#${bgId})`} />
      <rect x="0.75" y="0.75" width="34.5" height="34.5" rx="9.5" fill={`url(#${glowId})`} />
      <rect
        x="0.75"
        y="0.75"
        width="34.5"
        height="34.5"
        rx="9.5"
        stroke="rgba(255,255,255,0.14)"
        strokeWidth="1"
      />

      {/* 几何 Q 环形 */}
      <circle cx="17.2" cy="17.2" r="7.6" stroke="#f8fafc" strokeWidth="2.7" />

      {/* 中心 AI 星芒 */}
      <path
        d="M17.2 13.4C17.45 15.75 18.65 16.95 21 17.2C18.65 17.45 17.45 18.65 17.2 21C16.95 18.65 15.75 17.45 13.4 17.2C15.75 16.95 16.95 15.75 17.2 13.4Z"
        fill={`url(#${starGradId})`}
      />

      {/* 右下斜切 Q 字尾 / 对话气泡指向 */}
      <path
        d="M20.6 20.6L26.8 26.8"
        stroke="#0f1219"
        strokeWidth="5"
        strokeLinecap="round"
      />
      <path
        d="M20.8 20.8L26.8 26.8"
        stroke={`url(#${strokeGradId})`}
        strokeWidth="2.9"
        strokeLinecap="round"
      />
    </svg>
  );
}
