import { Image } from "nsh";
import { composerLines, kubai } from "./kubai";
import { isDefault, theme } from "./theme";

// Fit app-icon/marks/03-Domo.svg to the 24-unit grid without the app tile's padding.
// Lucide license in client/LICENSES/lucide.txt.
const paths = {
  Domo: '<path fill-rule="evenodd" fill="currentColor" d="M2.05 6.43C2.05 2.69 3.55 1.6 7.17 1.6L11.01 1.6C18.24 1.6 22.34 5.57 22.34 12C22.34 18.43 18.24 22.4 11.01 22.4L7.17 22.4C3.55 22.4 2.05 21.31 2.05 17.57ZM6.34 9.98C6.34 8.61 6.94 7.78 8.06 7.78C9.18 7.78 9.79 8.61 9.79 9.98L9.79 12.58C9.79 13.95 9.18 14.78 8.06 14.78C6.94 14.78 6.34 13.95 6.34 12.58ZM13.12 9.98C13.12 8.61 13.73 7.78 14.85 7.78C15.97 7.78 16.58 8.61 16.58 9.98L16.58 12.58C16.58 13.95 15.97 14.78 14.85 14.78C13.73 14.78 13.12 13.95 13.12 12.58Z"/>',
  Chat: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"/></g>',
  Inbox: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></g>',
  Tasks: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 5h8"/><path d="M13 12h8"/><path d="M13 19h8"/><path d="m3 17 2 2 4-4"/><path d="m3 7 2 2 4-4"/></g>',
  Schedules: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></g>',
  Agents: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><path d="M16 3.128a4 4 0 0 1 0 7.744"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><circle cx="9" cy="7" r="4"/></g>',
  Settings: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 5H3"/><path d="M12 19H3"/><path d="M14 3v4"/><path d="M16 17v4"/><path d="M21 12h-9"/><path d="M21 19h-5"/><path d="M21 5h-7"/><path d="M8 10v4"/><path d="M8 12H3"/></g>',
  Close: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></g>',
  Send: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></g>',
  Sidebar: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></g>',
  Add: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></g>',
};

export type IconName = keyof typeof paths;
export function Icon(props: { name: IconName; color: string; size?: number }) {
  const duo = () => {
    const name = props.name;
    return isDefault() && name !== "Domo" && name !== "Add" && name !== "Send" ? kubai[name] : undefined;
  };
  const src = () => {
    const name = props.name;
    const glyph = duo();
    let body: string;
    if (glyph) {
      // Native SVG has no CSS color-mix. Resolve the two Gallery hex inks before decoding.
      const base = theme().dark ? theme().bgDeep : "#ffffff";
      const secondary = "#" + [1, 3, 5].map(i => {
        const ink = parseInt(props.color.slice(i, i + 2), 16);
        const background = parseInt(base.slice(i, i + 2), 16);
        return Math.round(ink * 0.32 + background * 0.68).toString(16).padStart(2, "0");
      }).join("");
      body = glyph.replaceAll("currentColor", props.color).replaceAll("secondary", secondary);
    } else {
      const path = isDefault() && (name === "Add" || name === "Send") ? composerLines[name] : paths[name];
      body = path.replaceAll("currentColor", "black");
    }
    const grid = glyph ? 16 : 24;
    return "data:image/svg+xml," + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${grid}" height="${grid}" viewBox="0 0 ${grid} ${grid}" fill="none">${body}</svg>`,
    );
  };
  // Mount at the target size so a theme change doesn't rescale the previous raster.
  return <If when={duo()} else={<Image src={src()} style={{ width: props.size ?? 16, height: props.size ?? 16, tintColor: props.color }} />}>
    <Image src={src()} style={{ width: props.size ?? 15, height: props.size ?? 15 }} />
  </If>;
}
