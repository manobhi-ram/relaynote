import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement>

function IconFrame({ children, ...props }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="20"
      viewBox="0 0 24 24"
      width="20"
      {...props}
    >
      {children}
    </svg>
  )
}

export function SearchIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <circle cx="11" cy="11" r="6.5" stroke="currentColor" strokeWidth="1.8" />
      <path
        d="m16 16 4 4"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.8"
      />
    </IconFrame>
  )
}

export function PlusIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path
        d="M12 5v14M5 12h14"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.9"
      />
    </IconFrame>
  )
}

export function TrashIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path
        d="M5.5 7.5h13M9 4.5h6l1 3H8l1-3Z"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.6"
      />
      <path
        d="m7.5 8.5.8 11h7.4l.8-11M10.5 11v5M13.5 11v5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.6"
      />
    </IconFrame>
  )
}

export function LogoutIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path
        d="M10 5H5v14h5M14 8l4 4-4 4M8 12h10"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.7"
      />
    </IconFrame>
  )
}

export function NoteIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path
        d="M6 3.8h8.5L19 8.3v11.9H6V3.8Z"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.6"
      />
      <path
        d="M14.5 3.8v4.5H19M9 12h7M9 15.5h5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.6"
      />
    </IconFrame>
  )
}
