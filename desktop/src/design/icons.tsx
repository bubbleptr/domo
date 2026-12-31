import { Image } from "nsh";
import { composerLines, kubai } from "./kubai";
import { isDefault, theme } from "./theme";

// Shared Domo artwork from client/src/design.rs. Lucide license in client/LICENSES/lucide.txt.
const paths = {
  Domo: '<path fill-rule="evenodd" fill="currentColor" d="M12 1.5a10.5 10.5 0 1 1 0 21a10.5 10.5 0 1 1 0-21ZM8.6 7.6c-1.2 0-2 1.1-2 2.6s.8 2.6 2 2.6s2-1.1 2-2.6s-.8-2.6-2-2.6ZM15.4 7.6c-1.2 0-2 1.1-2 2.6s.8 2.6 2 2.6s2-1.1 2-2.6s-.8-2.6-2-2.6Z"/>',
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
