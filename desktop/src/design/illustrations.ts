// Two-tone illustrations from client/src/design.rs. Resolve currentColor here
// because SVG images have a separate document from the surrounding view.
export const illustrations = {
  chat: `
    <circle cx="112" cy="46" r="26" fill="#C96442" fill-opacity="0.24"/>
    <rect x="46" y="50" width="72" height="86" rx="8" transform="rotate(-6 76 87)" fill="#C4A882" fill-opacity="0.34"/>
    <g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
    <g transform="rotate(-6 76 87)"><rect x="40" y="44" width="72" height="86" rx="8"/><path d="M54 64 H96"/><path d="M54 78 H90" stroke-opacity="0.5"/><path d="M54 92 H80" stroke-opacity="0.5"/></g>
    <line x1="20" y1="140" x2="140" y2="140" stroke-opacity="0.3"/>
    </g>
    <g transform="rotate(-50 117 108)" stroke-linejoin="round" stroke-linecap="round">
    <rect x="130" y="101" width="8" height="14" rx="3" fill="#C96442" fill-opacity="0.45"/>
    <path d="M96 101 H135 a3 3 0 0 1 3 3 V112 a3 3 0 0 1 -3 3 H96 L82 108 Z M130 101 V115 M96 101 V115" fill="none" stroke="currentColor" stroke-width="3"/>
    <path d="M82 108 L87 105.5 V110.5 Z" fill="currentColor"/>
    </g>`,
  inbox: `
    <circle cx="114" cy="42" r="22" fill="#C96442" fill-opacity="0.24"/>
    <path transform="translate(6 -5)" d="M24 104 H48 L56 116 H104 L112 104 H136 V130 a6 6 0 0 1 -6 6 H30 a6 6 0 0 1 -6 -6 Z" fill="#6F9474" fill-opacity="0.3"/>
    <circle cx="80" cy="86" r="11" fill="#C96442" fill-opacity="0.3"/>
    <g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
    <path d="M48 104 V47 a7 7 0 0 1 7 -7 H105 a7 7 0 0 1 7 7 V104"/>
    <path d="M60 56 H92"/><path d="M60 68 H100" stroke-opacity="0.5"/>
    <path d="M75 86 L79 90 L86 82"/>
    <path d="M24 104 H48 L56 116 H104 L112 104 H136 V130 a6 6 0 0 1 -6 6 H30 a6 6 0 0 1 -6 -6 Z"/>
    </g>`,
  tasks: `
    <circle cx="116" cy="50" r="22" fill="#C96442" fill-opacity="0.24"/>
    <path transform="translate(6 -5)" d="M38 92 H122 V118 a14 14 0 0 1 -14 14 H52 a14 14 0 0 1 -14 -14 Z" fill="#C4A882" fill-opacity="0.38"/>
    <g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
    <path d="M38 92 H122 V118 a14 14 0 0 1 -14 14 H52 a14 14 0 0 1 -14 -14 Z"/>
    <path d="M38 102 H26 M122 102 H134"/>
    <path d="M42 86 a38 20 0 0 1 76 0 Z"/>
    <path d="M73 66 V61 H87 V66"/>
    <path d="M14 138 H146" stroke-opacity="0.3"/>
    </g>`,
  schedules: `
    <rect transform="translate(6 -5)" x="30" y="42" width="72" height="90" rx="8" fill="#C4A882" fill-opacity="0.36"/>
    <circle transform="translate(5 -5)" cx="124" cy="112" r="20" fill="#6F9474" fill-opacity="0.34"/>
    <circle cx="66" cy="98" r="10" fill="#C96442" fill-opacity="0.4"/>
    <g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
    <rect x="30" y="42" width="72" height="90" rx="8"/>
    <path d="M30 62 H102 M48 34 V50 M84 34 V50"/>
    <circle cx="124" cy="112" r="20"/>
    <path d="M124 100 V112 L132 118"/>
    <path d="M14 138 H146" stroke-opacity="0.3"/>
    </g>
    <g fill="currentColor">
    <circle cx="46" cy="80" r="3" fill-opacity="0.5"/><circle cx="66" cy="80" r="3" fill-opacity="0.5"/><circle cx="86" cy="80" r="3" fill-opacity="0.5"/>
    <circle cx="46" cy="98" r="3" fill-opacity="0.5"/><circle cx="66" cy="98" r="3.4"/><circle cx="86" cy="98" r="3" fill-opacity="0.5"/>
    <circle cx="46" cy="116" r="3" fill-opacity="0.5"/><circle cx="66" cy="116" r="3" fill-opacity="0.5"/>
    </g>`,
  setup: `
    <circle cx="64" cy="66" r="26" fill="#C4A882" fill-opacity="0.38"/>
    <rect x="30" y="104" width="34" height="22" rx="5" transform="rotate(-10 47 115)" fill="#C96442" fill-opacity="0.32"/>
    <g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="58" cy="72" r="20"/>
    <circle cx="58" cy="72" r="6"/>
    <path d="M76 81 L128 105 M110 97 L105 108 M122 102 L117 113"/>
    <path d="M48 90 Q44 98 46 104"/>
    <rect x="30" y="104" width="34" height="22" rx="5" transform="rotate(-10 47 115)"/>
    <path d="M20 138 H140" stroke-opacity="0.3"/>
    </g>
    <circle cx="40" cy="113" r="2.4" transform="rotate(-10 47 115)" fill="currentColor"/>
    <path d="M120 28 Q122 37 131 39 Q122 41 120 50 Q118 41 109 39 Q118 37 120 28 Z" fill="#C96442"/>`,
  offline: `
    <path transform="translate(5 -5)" d="M52 134 V82 a28 28 0 0 1 56 0 V134 Z" fill="#C96442" fill-opacity="0.3"/>
    <g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
    <path d="M52 134 V82 a28 28 0 0 1 56 0 V134"/>
    <path d="M65 88 q5 5 10 0 M85 88 q5 5 10 0"/>
    <path d="M28 134 H132"/>
    </g>
    <path d="M114 50 h12 l-12 13 h12 M132 30 h8 l-8 9 h8" fill="none" stroke="#C96442" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`,
} as const;
