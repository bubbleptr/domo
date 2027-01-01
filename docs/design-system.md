# Domo 设计系统规范

默认客户端使用 [NSH 0.12.0 + TSX](../desktop/README.md)。界面设计围绕单流对话、任务状态和交付物，范围见 [spec.md §1.2](spec.md)。现行主题与组件分别维护在 [desktop/src/design/](../desktop/src/design/) 和 [desktop/src/components.tsx](../desktop/src/components.tsx)。文末保留旧版 Rune 的设计参数和测试方法，用于视觉对照与回退。

## 应用图标

默认图标用「半圆」轮廓和「青柠」配色。字母 D 中的两处留白沿用聊天头像的双眼。左上和右下的纹理取自思考动效的点阵，在 64 × 64 网格上用 Bayer 有序抖色向中心渐隐。右下角底色较深，方格的透明度相应提高，让两角的纹理看起来轻重接近。[抖色层](../desktop/src/design/app-icon/Domo.icon/Assets/Dither.svg)独立于底色，系统深色外观会进一步降低它的亮度。切换应用内主题不会改变系统图标。

[桌面清单](../desktop/nsh.json)按平台选择[图标资源](../desktop/src/design/app-icon/)。macOS 打包时由 Xcode 26 或更高版本的 `actool` 编译 `Domo.icon`，生成支持系统外观的资源和旧系统使用的 `.icns`。Linux 使用 `Domo.png`。修改默认图标后，在 Icon Composer 中导出 256 × 256 像素的 macOS 默认外观，同步更新这张 PNG。

[备选工程](../desktop/src/design/app-icon/alternatives/)可在 Icon Composer 中单独打开。鸢尾、番石榴、白瓷沿用半圆轮廓，门廊、同频、接力采用不同轮廓，`Presence.icon` 保留第一轮的「常亮」。另存有 [Figma 导出的青柠矢量稿](../desktop/src/design/app-icon/Pear-Figma.svg)、[单色 SVG](../desktop/src/design/app-icon/marks/) 和[黑白轮廓对照](screenshots/icon-shapes.png)。

![四种轮廓及半圆图标的四套配色与明暗外观](screenshots/app-icons.png)

## 主题与材质

`Settings → General → Theme` 中的选择经 [setPreset](../desktop/src/design/theme.ts) 同时更新 NSH 内置控件和自绘表面。`theme()` 返回当前配色，`tone()` 返回状态前景和背景。页面应读取这些值，禁止硬编码色值。首次使用、读取旧值 `monochrome` 或 `warmPaper`、以及遇到未知值时使用 `default`。已有的 Pixel Glow 和 Aqua 选择保持不变。切换主题需保留输入内容。

| 预设 | 存储 ID | 外观 | 主要材质 |
| --- | --- | --- | --- |
| Default（默认） | `default` | 跟随系统 | NSH Gallery，绿色主操作、玻璃输入区、淡色用户气泡，Domo 回复直接排在页面上 |
| Pixel Glow | `pixelGlow` | 固定深色 | 深色表面，[WGSL 光效](../desktop/src/design/glow.tsx) 覆盖侧栏、输入框、背景和卡片 |
| Aqua | `aqua` | 固定浅色 | [条纹与气泡](../desktop/src/design/aqua.tsx)，可按下的按钮使用 `gel()` 渐变表面 |

三套预设共[四种配色](../desktop/src/design/palettes.ts)。[effects.tsx](../desktop/src/design/effects.tsx) 统一提供 `Bubble`、`ThinkingMatrix`、`ComposerSurface` 等组件。仅挂载所选主题需要的材质。开启系统“减少动态效果”后，思考点阵与 Pixel Glow 光效保持静止。着色器不可用时仍须显示文字、状态和操作。详见[动效与降级约定](../desktop/DESIGN.md)。

### 语义色与对比度

Default 用 `setTheme(null)` 清除固定主题覆盖，回到 `nsh.json` 指定的 [Gallery 主题](../desktop/src/design/gallery/README.md)。`nsh/base` 控件复用官方 `look/` 样式和交互状态。任务徽标使用 `solidTint()`，浅色完成徽标的文字混入 40% 正文色以保证对比度。

- 侧栏用 `bgDeep`，主面板用 `bgBase`，嵌套表面依次用 `layer01`、`layer02`。在 `bgBase`、`layer01`、`cardBg`、`cardFooterBg` 上，正文 `textBase`、次要文字 `textMuted`、弱提示 `textFaint` 的对比度分别至少为 12:1、4.5:1、3:1。
- Default 主按钮沿用 Gallery 的 `#0b2203` 和 `#62dc2e`，对比度约 9.48:1，其余主题至少为 4.5:1。用户气泡 `userBubbleInk` 对 `userBubble` 至少为 7:1。
- `tone("pass")` 表示完成，`attention` 表示待处理，`active` 表示运行或交互，`danger` 表示失败或拒绝。这四种状态的前景对背景至少为 4.5:1。`muted` 表示排队、关闭或空闲，使用 `textMuted` 和 `layer02`。状态需同时显示文字。

## 页面和控件

Default 使用 [NSH Gallery 桌面控件](https://github.com/longbridge/nsh/tree/v0.12.0/examples/nsh-gallery-ui/look)。输入框、卡片、用户气泡和聊天输入区的圆角依次为 8、10、18、22 点。聊天输入区空白和单行时按 22 点行高与两侧按钮居中，多行时向上展开。Pixel Glow 和 Aqua 保留原有材质和尺寸。

普通按钮高 28 点、字号 13 点，单行输入框和选择器高 32 点、字号 14 点。页标题用 16 点，辅助说明用 12 点。禁用按钮半透明。卡片正文和操作区分别使用 14、12 点纵向内边距，密集看板使用较小间距。

- [theme.ts](../desktop/src/design/theme.ts) 中的 `space` 从 `xxs` 到 `xxl` 依次为 2、4、8、12、16、20、24 点。正文跟随主题的 `fontFamily`，路径和文件标签等机器信息用 `mono`。图标统一由 [Icon](../desktop/src/design/icons.tsx) 渲染。
- Default 的聊天输入栏使用 Kubai 线性加号和上箭头。导航和关闭图标使用 [Kubai Icons 0.40.0 双色面性](https://icons.kubai.design/zh/docs/guides/duotone/) 的静态 SVG（[MIT 许可](../desktop/src/design/LICENSE-Kubai)）。次色混合 32% 主色和 68% 白色；深色外观用侧栏底色代替白色。Pixel Glow 和 Aqua 沿用原有的线性控件图标。
- 聊天标题栏的 Domo 头像取自应用图标的[单色 D 形](../desktop/src/design/app-icon/marks/03-Domo.svg)，去掉底板和外圈留白。三套主题都使用正文色，双眼镂空。
- [Chat](../desktop/src/pages/Chat.tsx) 内容列最宽 720 点，用户气泡居右，Domo 气泡和提问卡居左，气泡最宽 540 点。Chat、Inbox、Tasks 共用 `DecisionCard` 和 `Artifacts`，提问草稿和提交状态随页面切换保留。交付物在[审阅区](../desktop/src/review/Stage.tsx)预览，窄窗口使用弹窗。
- [Tasks](../desktop/src/pages/Work.tsx) 看板最宽 1280 点，固定为 `Queued · In progress · In review · Done` 四列。空间不足时切换到最宽 720 点的列表。看板与列表分别记住卡片的折叠状态。
- 复用 `Button`、`Field` 和[设置控件](../desktop/src/pages/SettingsControls.tsx)。主操作使用 `primary`，普通操作使用 `neutral`，低强调操作使用 `ghost`，危险操作使用 `danger`。可交互元素保留稳定的 `testID` 与可访问的 `accessibilityLabel`。共享按钮通过 `id`、`label` 传入这两个值。

## NSH 无头验收

在仓库根目录安装依赖后运行以下检查。

```bash
bun run desktop:check
bun run desktop:test
bun run desktop:build
```

[设计测试](../desktop/src/design/design.test.tsx) 用 `nsh/test` 检查四种外观、对比度、材质挂载和切换时的输入。修改交互后补充对应页面的回归测试。核对常规与窄窗口、侧栏缩放、键盘焦点和减少动态效果。使用 [Web 测试目标](../desktop/README.md) 可在云端生成布局截图。有图形环境时可运行 `bun run desktop:demo` 查看内存夹具。截图只用于检查，禁止提交临时产物或覆盖 `client/fixtures/shot.png`。

macOS 实机需单独核验文字排版、输入法、VoiceOver、全局快捷键、系统通知和 Metal 动效。

---

<details>
<summary>旧版 Rune 设计与回退检查（仅适用于 client/）</summary>

以下章节记录旧版 Rust + `rune` / `rune-kit` 的组件与渲染参数，源码见 [client/src/design.rs](../client/src/design.rs)。

## 1. 核心理念：总管与凭据（Majordomo & Ledger）

Domo 不是代码编辑器，也不做重型 Diff 查看器（见 [spec.md](spec.md) §1.2）。界面只服务两件事：**轻快的单流对话（前厅）** 与 **清晰的任务状态与结果交付（任务板 / 提问卡 / 一等产物）**。

1. **极简黑白墨色主调**：日常表面、边框、气泡、主操作按钮全部使用纯中性黑白灰（OKLCH 无色相墨色阶梯），最大程度减少视觉噪音，让注意力自然落在**状态、提问与产物**上。
2. **彩色只属于语义状态**：绿色（完成/就绪）、琥珀色（待人工注意/重试/搁浅）、蓝色（运行中/交互提问）、红色（失败/拒绝/告警）是全界面唯四的彩色信号，禁止装饰性用色。
3. **人话与机器事实字体分离**：
   - `SF Pro`（macOS 系统字体 `"System Font"`，缺失时回退内置 `Inter`；`kit.ty.*`）负责人类对话、标题、按钮与说明。
   - `ui-monospace`（macOS 上即 `SF Mono`；`kit.ty.mono` / `theme.mono_small()`）专用于**机器事实**：任务 ID、teammate 名称、运行次数、工作区路径、环境变量名与非图片产物标签。

---

## 2. 单点换肤与预设架构（`ThemeSeed` / `ThemePreset`）

当前默认视觉风格为 `ThemePreset::Default`（`ThemeSeed::DEFAULT`，纯黑白墨色）。未来如要切换基础中性灰阶或品牌强调色，**只需修改 `ThemeSeed::DEFAULT`（或传入 `Theme::from_seed`）**，页面与组件代码无需改动：

- `neutral_hue` / `neutral_chroma`：控制整套表面与次要文本的中性底色倾向（`0.0` 为纯灰）。
- `accent: Option<(Color, Color)>`：可选 `(light_accent, dark_accent)`，用于主按钮（`ButtonVariant::Contrast` / `Submit`）与用户消息气泡；内部通过 `best_ink` 按 WCAG 对比度自动反算前景色。

在此之上，客户端通过 `ThemePreset` 提供可在 `Settings → General → Theme` 实时切换的策展主题（存入本机 `prefs.json` 的 `"theme"` 键，未知或损坏值自动回落至 `Default`）：

- **`ThemePreset::Default`（默认）**：纯中性黑白墨色，主按钮对比度 `≥ 10:1`。
- **`ThemePreset::PixelGlow`**：深黑 OLED 炭墨表面搭配原生 Metal/WGSL GPU 合成器（`client/src/fx.rs`、`DomoCompositor`）。仅在该主题下挂载 `El::effect` 槽位：`MARK_COMPOSER` 在输入胶囊底缘绘制随输入/生成状态、实时键入频率（`TypingCadence` 漏桶积分 + 连续波相位，打字越快波峰越高、粒子跃升越高且每次敲击带瞬态脉冲）与指针位置律动的像素矩阵光谱波、离散发光粒子与 SDF 边缘高光（光谱底色为无缝循环调色板，随连续波相位与低频噪声沿底缘持续流动、打字越快流得越快；空闲时为冰蓝/长春花/紫/玫瑰/薄荷柔和流光，活跃/发送时升起全彩光谱），`MARK_CARD` 为进行中/待审阅任务卡与凭据卡表头顶缘添加极细的像素微光，`MARK_AMBIENT` 在主背景撒入极低透明度的闪烁像素尘，`MARK_SIDEBAR` 在左侧栏用嵌套域扭曲 fBm（Domain-Warped fBm）采样 `3pt` 像素点阵绘制非周期有机暗调像素星云并向主栏边界自然衰减，绝不喧宾夺主；系统减弱动态（`reduced_motion`）开启时自动冻结为静态帧。切换回 `Default` 时只为 Domo 的思考点阵（`MARK_MATRIX`，见 §5.1）运行合成管线；没有点阵在屏的帧直接走 rune 默认绘制（零额外 GPU 开销）。
- **`ThemePreset::Aqua`**：固定亮色（忽略系统暗色），材质为 `BubbleMaterial::Aqua`。整套界面取自 Aqua：浅灰钢蓝表面阶梯、`rgb(29 29 31)` 正文、Aqua 蓝 `rgb(28 111 220)` 主按钮/链接/焦点/思考点阵。主按钮与次按钮为果冻胶囊（`aqua::faces()` 的 `primary` / `secondary`，见 §5.3）。凝胶只给可按的控件，气泡保持安静（`aqua::bubble_palette` 提供的双色渐变、1pt 浅色边、顶部白色 `inset` 细线与一层淡投影，不带 `gloss` 高光层、明暗分界或内发光，多行文字不会被横线切开）：对话气泡由 `fx::aqua_bubble`（`MARK_AQUA_BUBBLE`，静态，不请求动画帧）在单条 WGSL SDF 管线里与经典 iChat 弯钩小尾巴一体绘制，同一发送者连续气泡只对末尾一条（`!run.before`）画尾巴，使 1pt 描边、渐变与投影自然包住尾巴且在细条纹底板上无接缝。用户气泡为浅蓝底深海军蓝字（`aqua::mine_ink()`），domo 气泡为白到浅灰；每一档渐变上用户气泡不低于 7:1、domo 气泡不低于 12:1，由 `aqua_meets_the_contrast_floors_with_its_reference_bubble` 锁定。Composer 仍是浮在条纹上的胶囊，不做独立底栏：胶囊取 `field` 表面（白底、灰边、顶部内阴影）；＋ 取 `secondary` 银色凝胶，发送取 `primary` 蓝色凝胶，无内容时按参考稿的禁用按钮整体淡到 `FACE_DISABLED`（0.5），仍是蓝色。全页只有这两个圆按钮在 Chat 里带 `gloss`，由 `aqua_is_picked_in_settings_and_keeps_its_gel_on_controls_not_bubbles` 锁定。没有文字阴影（rune 不支持）。气泡与正文（`kit.ty.body`）使用 `Lucida Grande`（`Family::Named("Lucida Grande")`：rune 只在含逗号时按 CSS 列表解析，单个名字若带引号会找不到字体、悄悄回落到无衬线，由 `aqua_body_text_sets_in_lucida_grande` 锁定）。Aqua 的 Markdown 行内代码不加内边距（`inline_code_pad(0.0)`）：rune 会把代码块两侧的窄空格塞进行盒，正文为 Lucida Grande 时这一步塌陷，整行被拉高到数万点；由 `every_preset_lays_out_inline_code_and_cjk_as_tall_as_default_does` 锁定。Chat 底板为 3pt 横向细条纹（`fx::pinstripes`，`MARK_PINSTRIPE`，静态，不请求动画帧），其他页面用条纹均值灰 `bg_base`。

---

## 3. 表面层阶与对比度约束

由 `Theme::new(dark)` 统一配置 `rune_kit::Kit`，禁止页面层再使用 `rune::tok` 或直接写死 `oklch(...)` / `Color::...`：

| Token | 用途 | 暗色（OKLCH L） | 亮色（OKLCH L） |
| :--- | :--- | :--- | :--- |
| `bg_deep` / `page` | 窗口底层与侧栏底板 | `0.145` | `0.952` |
| `bg_base` | 主面板（`main-pane`）、输入框底、Settings 弹窗底 | `0.182` | `0.988` |
| `layer_01` | 标准卡片（`surface_card`）、Composer 外框、Domo 气泡 | `0.215` | `0.974` |
| `card_bg` | Chat 凭据卡 Header + Body 背景 | `0.222` | `1.000`（纯白） |
| `card_footer_bg` | Chat 凭据卡 Footer 浅灰动作栏（上方带 `0.5pt` 分割线） | `0.194` | `0.966` |
| `layer_02` | 嵌套块（teammate slot、已挂载附件 chip、Muted 胶囊） | `0.250` | `0.950` |
| `bg_contrast` | 主操作按钮（`Send`、`Save`、`Continue`）与亮色用户气泡 | `0.945`（反白墨） | `0.185`（深墨） |
| `border_base` / `border_muted` | 基于 `text_base` 低透明度的半透明描边 | `12%` / `8%` | `11%` / `7%` |

**强制对比度底线（已由 `design::tests` 单元测试锁定）**：
- `text_base` ≥ 12:1、`text_muted` ≥ 4.5:1、`text_faint` ≥ 3.0:1（相对 `bg_base`、`layer_01`、`card_bg` 与 `card_footer_bg`）。
- `bg_contrast` 上的 `text_contrast` ≥ 10:1；用户气泡文字对比度 ≥ 7:1。
- 所有彩色 `Tone` 的 `fg` 在其对应 `bg` 上 ≥ 4.5:1。

---

## 4. 五级语义状态字典（`design::Tone`）

全客户端所有状态标识（Chat 决策卡、Tasks 任务状态、Agents 队友槽位、Settings/Vault 状态）必须通过 `Tone` 映射：

| `Tone` | 语义 | Chat 决策卡 | Tasks 状态胶囊 | 系统 / Vault 状态 |
| :--- | :--- | :--- | :--- | :--- |
| `Tone::Pass` | 已完成 / 已就绪 | 历史通过卡 | `completed`（或就绪状态） | `Running`、`Saved`、Codex `Ready` |
| `Tone::Attention` | 等待注意 / 待验收 / 重试 / 搁浅 | 历史审批卡 | `in review`、`needs approval`、`retrying`、`needs follow-up`（带琥珀点） | `Setup`、`Missing`、`restart_pending`、Codex `Not logged in` / `Not found` |
| `Tone::Active` | 后台运行 / 交互提问 | `Question` 提问卡 | `running`、`waiting on reply`（带蓝点） | — |
| `Tone::Danger` | 失败 / 拒绝 / 异常 | 历史拒绝卡 | `failed`（`dead`） | `Not running`、`domod` 断连提示、表单报错、Codex `Error` |
| `Tone::Muted` | 已关闭 / 空闲 / 只读 / 排队 | 已消解的单行留痕 | `queued`、`queued for <worker>`、`waiting for <worker>`、`closed`、`unknown` | `Connecting`、`From environment`、`Idle` |

---

## 5. 间距标尺与原语组件

### 5.1 空间与版心（`design::space` · `design::layout`）
- **4pt 间距阶梯**：`XXS (2)` · `XS (4)` · `SM (8)` · `MD (12)` · `LG (16)` · `XL (20)` · `XXL (24)`。
- **统一版心**：Chat、Inbox、Agents 页面与 Tasks 列表视图内容列统一 `layout::PAGE_MAX_W = 720.0`；Tasks 看板最宽 `layout::BOARD_MAX_W = 1280.0`（见 `board_column`）；Settings 对话框 `760 × 600`。
- **嵌套圆角同心**：内层贴着外层边角、间距 `gap` 小于外层圆角时，内外圆角应满足 `outer = inner + gap`，让两条圆弧同一圆心（如 `board_column` 为 `radius.lg + SM`，卡片保持 `radius.lg`）。胶囊（半径 = 高度/2）不受此限；`gap ≥ outer` 时规则不再约束。
- **连续曲率圆角**：大面积表面（卡片、票据卡、有卡片的看板列（空列只有列头，放不下曲线）、内嵌分组、Settings 窗口与标题栏、Lightbox、菜单、Toast）用 `El::continuous_corners()`（Apple 的 continuous 曲线），消除圆弧接直边处的曲率突变。贴着父元素圆角的子层（票据卡底部操作条、标题栏顶角）要一起开。胶囊与圆形（状态徽标、圆点、开关、圆按钮、输入胶囊）一律保持圆弧：连续曲线从角上要占约 1.53 倍半径的边长，放不下时 rune 会把它画成方块。尺寸会缩成胶囊的表面用 `design::smooth_corners(e, radius, short)`，只在 `continuous_fits` 成立时开启。气泡按单行高度判断，所以 Default 的气泡开启，Aqua 的单行气泡保持胶囊。由 `pills_and_circles_never_take_continuous_corners` 锁定。Pixel Glow 光效（`fx::slot`）的着色器只认圆弧，对它开连续圆角无效；任务卡的光效由卡片的连续圆角裁切兜住，票据卡头部光效未裁切，实测在卡片圆角内看不出越界。
- **Chat 裁切**：自动贴底时，最后一条消息的外缘与输入胶囊上沿留出 `space::XL`（20pt）。消息视口延伸到输入胶囊的垂直中线。胶囊用不透明表面盖住气泡，上半部圆角外仍可看到经过的内容，中线以下全宽裁切。底部没有模糊或渐变，顶部 48pt 使用四层磨砂（σ1 / 3 / 6 / 10），每隔 12pt 交叉淡出，染色取自当前主题的 `bg_base`。整个 Chat 页内缩 `PANE_BORDER`（1pt）放在主面板描边以内：子元素会画在父元素的描边之上，不内缩的话滚到顶部的消息会盖住描边。磨砂顶角圆角取 `radius.lg - PANE_BORDER`。圆角写在模糊元素自身的 `corners` 上，不用 `clip_corners`：按 rune 文档，复杂的裁切交集会画成独立图层，而图层里的 backdrop 只有图层自己已经画过的内容，实测模糊几乎消失。圆角最大只能取盒子高度的一半，所以较矮的磨砂层，模糊元素至少要有两倍圆角高，再由本层的渐隐裁切截回原高度。
- **Chat 双侧对话泳道**：
  - 用户气泡居右、Domo 气泡居左（上限 `BUBBLE_MAX_W = 540.0`）；`domo` 气泡内紧随正文展示任务内联图片与产物文件芯片。
  - Chat 中的决策卡（`Question` 及宽容解码的历史卡片）及已消解留痕行统一通过 `design::left_lane` 落在左侧 Domo 对话泳道中，卡片按内容自适应宽度（`CARD_MIN_W = 300.0` .. `CARD_MAX_W = 480.0`），不会切入右侧用户泳道（Agents / Settings 页与 Tasks 列表视图则使用铺满 `720pt` 版心的 `surface_card`）。

- **原生物理动效与共享元素（全主题通用）**：
  - 气泡材质（`design::BubbleMaterial`，由 `ThemePreset::material()` 决定，`Theme.material` 读取）：材质持有气泡的全部动效（`BubbleMaterial::motion()`）。`Default` / `PixelGlow` 为 `Solid`，`Aqua` 为 `Aqua`。气泡外观由 `design::bubble_surface` 按材质绘制，圆角与同组相接处的收紧圆角取 `Theme.bubble_radius` / `bubble_join`。
    | 材质 | 对话流整体弹簧（`stream` 的 `token_motion`） | 发送入场 | 回复展开（左上角起） | 逐词出现 | 思考点阵 |
    | :--- | :--- | :--- | :--- | :--- | :--- |
    | `Solid` | 0.42 s / 阻尼 0.86 | 自下方 22pt 升起，0.9→1，0.38 s | 0.5→1，0.56 s | 0.24 s 淡入 | 5×5 拨弦：基频 + 较弱的二倍频 |
    | `Aqua` | 0.46 s / 0.74 | 果冻：0.5→1，响应 0.5 s、阻尼 0.5，从顶边锚定，回弹向下不压上一条 | 略超出自身尺寸，0.76 s | 0.30 s | 5×5 水滴：每 0.9 s 一滴，环形波指数衰减 |
    rune 的出场/入场只走一条弹簧，参考稿中的 cubic-bezier、`steps()` 与较短淡入一律用同时长零回弹弹簧近似；气泡离场（发送失败、未发出的回复）只淡出。
  - 发送：输入胶囊提交后立即生成乐观气泡（`pending-send:<id>`），按材质在原位升起入场（不再从 `composer` 飞入）；即使正在往上翻看历史，发送也会让对话流滑回底部（`Tx::scroll_to_bottom("viewport")`），入场在视野内播放。`domod` 回显对应 `User` 记录后沿用 `pending-send:<id>` 节点键，入场不中断、不重播。
  - 思考与回复：`activity` 行用 `fx::matrix` 在 GPU 合成器（`MARK_MATRIX`，任意主题）绘制 `layout::MATRIX`（28pt）见方的材质点阵（平涂圆点，静止时约 26% 不透明、点亮时满，约 1/30 s 快门运动模糊，颜色取 `Theme.matrix_ink` 即主题强调墨色），旁边保留文字。首段 `Typing` 到来时回复气泡（`domo-reply:<n>`）以全强度从左上角展开，文字按材质逐词出现；最终 `domo` 记录接管同一节点键（`Ui::feed_item_key`），不重新挂载。正在流式或逐词出现的文字始终走 Markdown 树（不走纯段落 `text` 快捷路径），第二段或格式到来时第一段保持同一节点，只有新词淡入。
  - 无 `Activity` 时的思考：发送被确认（`Ack` 匹配到待发消息）且此时尚无回复在打字时，`Ui.thinking_until` 记下 60s 截止时间，点阵以 `Thinking` 显示；收到 `Typing` / `TypingEnd` / `Activity(None)` / `domo` 记录、快照（重连后的 `load`）或截止时间到（`poll_thinking`）即撤下，绝不常驻。显示条件统一由 `Ui::thinking_label()` 给出（还要求连接在线），合成器门控与输入框能量也读它。
  - 入场只播放一次：只有 Chat 在屏时到达的气泡（`Ui::fresh`）带材质入场与逐词出现；下一条气泡到达时（`Ui::arrive`）之前的气泡即结束入场（仍在流式输出的回复除外），下一次发送不会让上一条回复再动一次；回复的文字树在挂载期间保持不变（`Ui::live`），结束逐词出现不会重挂文字。离开 Chat（`Ui::show`）即清空，被更新消息挤出 200 条窗口的气泡也随即移出（`Ui::forget_trimmed`），历史、快照、加载更早、在其他页面期间到达的消息与切回 Chat 都整体静默挂载。服务端推送的提交默认瞬时落地，`Ui::receive` 仅对「回复开始」「activity 出现」「新到的 user/domo 气泡」调用 `Tx::animated`。减弱动态时只保留淡入，点阵定格为一帧。
  - 任务卡片共享元素（`El::matched`）：`Tasks` 页每张任务卡绑定 `task-card:<id>`，在四列看板与列表视图切换或跨列流转时自动平滑滑行形变。
  - 图片默认灯箱（`lightbox:<scope>:<idx>`）：已解码的产物截图缩略图（`artifact:<scope>:<idx>`）与用户上传图片（`attachment:<scope>:<idx>`）默认点击即在全窗磨砂灯箱中放大预览，支持自适应视口尺寸、共享元素弹簧缩放与 `Esc` / 点击遮罩关闭，并在灯箱头部提供 `Open in Finder` / `Open` 操作按钮（未就绪/缺失图片及非图片产物仍保持直接打开文件）。

### 5.2 Domo 专属原语与操作层级
基础表单控件直接使用 `rune-kit`（`TextInput` 以 `.themed(t)` 构建、`Combobox`、`Sidebar`、`SplitView`、`Toolbar`），按钮用 `design::PushButton`（见下文按钮层级规则），开关用 `design::ToggleSwitch`、分段控件用 `design::Segmented`、下拉选择用 `design::PopUpButton`、通知用 `design::AlertToast`（见 §5.3），Domo 专属布局与凭据一律使用 `design.rs` 导出原语：

- **`design::surface_card(t)`**：标准卡片容器（`layer_01`、`0.5pt` `border_base`、`radius.lg`），用于 Tasks / Agents / Settings / 画廊（铺满所属列宽）。
- **`design::board_column(key, title, count, t, cards)`**：Tasks 看板的一列（`bg_deep` 下沉泳道 + 大写列名 + 计数），按工作生命周期分 **4 列 `Queued` / `In progress` / `In review` / `Done`** 等宽，单列不窄于 `layout::COLUMN_MIN_W = 146.0`；页面放不下 4 列时 Tasks 自动退回列表视图。看板卡片默认折叠（标题、两行摘要、状态行），展开后显示 `worker`、运行次数、完整摘要、产物图片/文件与操作按钮。列表视图卡片默认展开，点标题行（键 `fold:<taskId>`）可收起为标题、状态徽标与 `worker` 行；Inbox 的 `Show in Tasks` 会同时展开两种视图里的该卡片。
  列表与看板卡片都按内容区宽度排版。产物图保留比例，最高 220 pt，最多显示到原图的逻辑尺寸。摘要和产物标签里的长标识符按需断行。
- **`design::left_lane(child)`**：将 Domo 侧决策卡或已消解留痕置入 Chat 左侧对话泳道，保证视觉上与用户右栏清楚分区。
- **`design::ticket_card(tone, tag, title, mono_sub, t, body, footer)`** / **`design::wide_ticket_card(...)`**：三段式账本凭据卡（Header 含标题 + 右侧语义 `status_pill` + 等宽元信息行；纯白/高提亮 `card_bg` 的 Body；上方带 `0.5pt` 分割线且底色为浅灰 `card_footer_bg` 的 Footer 按钮区）；`ticket_card` 在 Chat 左侧泳道按 `CARD_MIN_W`–`CARD_MAX_W` 自适应伸缩，`wide_ticket_card` 铺满 `Inbox` 页的 `720pt` 内容列。
- **`design::status_pill(label, tone, dot, t)`**：五级语义徽标（`6pt` 小圆角、无描边、浅色 `tone.bg` 底与 `tone.fg` 字），可选 `6pt` 圆点取 `tone.fg` 的 60% 透明度；`Active` / `Attention`（进行中、等待回复）圆点以 2s 周期呼吸（减弱动态时保持实心），内置 `role("status")` 与 `label` 供无障碍与无头测试读取。
- **Mermaid 图**：气泡里的 ```` ```mermaid ```` 围栏由 rune-kit 的 `mermaid` feature（`rune-mermaid`，纯 Rust 原生绘制，无 WebView/JS）画成图，卡片沿用代码块的 `code_bg` + `code_border`，最宽为气泡正文列（`BUBBLE_MAX_W - 2·MD`），`copy:<at>:<n>` 复制源码按钮放在卡片上方的一行右侧（图会铺满卡片，不能像代码块那样压在右上角）；流式时按已到达的完整行逐步出图。rune 不认识的图类型退回成代码块，这种退回的代码块没有复制按钮（rune 不对它调用 `code_frame`）。由 `a_mermaid_fence_in_domo_s_reply_draws_as_a_diagram_with_its_source_to_copy` 与 `an_open_mermaid_fence_in_domo_s_typing_draws_its_complete_lines` 锁定，可用 `--scene mermaid` / `aqua-mermaid` 检查。
- **`design::code_well(t)`**：内凹等宽代码块（`code_bg` + `0.5pt` `code_border`），用于兼容展示历史调用详情等结构化等宽内容。
- **`design::section_head(title, desc, t)`**：卡片标题 + 自动折行副标题。
- **`design::field_aligned(control)`**：替代魔法 `.mt(24.0)`，让同行操作按钮对齐 `Field` 控件区（`FIELD_CONTROL_TOP = 24.0`）。
- **`design::icons::*`**：集中管理全部客户端 SVG 图标，界面图标取自 [Lucide](https://lucide.dev)（`24×24` 视口、`stroke-width=2` 圆角描边，ISC 许可）；品牌头像 `DOMO` 仍为手绘；通用符号（关闭、复制、搜索）优先复用 `t.kit.glyph`。

**按钮层级规则**：
1. 唯一主操作（`Send`、`Save`、`Complete`、`Continue`）：`ButtonVariant::Contrast`（或 Toolbar 中的 `Submit`）。
2. 安全次操作（`Answer in Chat`、`Cancel`、`Dismiss`）：`ButtonVariant::Neutral`。
3. 辅助/添加操作（`Add teammate`、`Open in Finder`、`Open log`、`Open Vault`）：`ButtonVariant::Outline`。
4. 低危/破坏性次操作（`Discard`、`Remove`）：`ButtonVariant::GhostMuted`；在途强制中断（Tasks 页 `Stop` / `Discard`）使用 `ButtonVariant::Danger`。

**按钮经 `design::PushButton` 构建**：`PushButton::new(label).variant(v).key(key).build(t)`，与 rune-kit `Button` 同一套构建方法。主题有表面（§5.3）时，`Contrast` / `Submit` 取 `primary`，`Danger` 取红色果冻 `danger`，`Neutral` / `Warning` 取 `secondary`；`Faces.buttons_step_up` 为真时（Aqua），所有按钮（含无表面变体）都按大一档尺寸构建，Regular 按 Large（28pt）构建、Small 按 Regular（24pt）构建，混排一行仍然等高；表面带 `ink` / `emboss` 时，用 `Button::label_with` 自绘标签；其余变体与无表面主题直接交给 rune-kit 原样绘制。键、标签与焦点留在内部的 rune-kit 按钮上，无头测试照常按键查找。

Chat、Inbox 和 Tasks 共享决策卡的提交状态。点击后立即禁用决策按钮，所选按钮显示 `Working…`。结算期间仍可切换页面和发送消息。失败时在当前 Chat、Inbox 或 Tasks 页显示错误，保留回复草稿供重试。

### 5.3 主题表面（`design::Face` / `design::Faces`）

rune-kit 控件只会画扁平色、`Elevation` 阴影和两段渐变。主题需要更丰富的材质时，不为每个主题另写组件，而是按角色交出一组表面数据，控件统一读取：

- **`Face`**：一块表面的画法——底色 `fill`、可选竖向渐变 `stops`、描边 `edge`、按顺序叠加的阴影 `shadows`（含 `inset`）、可选高光 `gloss`、控件圆角 `radius`（`None` 沿用 `kit.radius`），悬停/按下叠色 `hover` / `pressed`，以及可选的文字色 `ink` 和浮雕 `emboss`（`(dy, 颜色)`：在文字后面偏移 `dy` 点再画一份，近似参考稿的 `text-shadow`，因为 rune 不支持文字阴影）。`Face::paint(el, height)` 把它画到元素上。
- **`Gloss`**：顶部白色渐隐高光层（键 `gloss`、无障碍隐藏、位于内容之下）。位置与尺寸用 `Span`：`Points(pt)` 固定点数（气泡），`Share(f)` 按控件高度比例（按钮随尺寸缩放）。
- **`Faces`**：按角色给出的表面，目前为 `primary`、`secondary`、`danger`、`bubble_mine`、`bubble_theirs`、`switch_on`、`switch_off`、`knob`、`segment`、`segment_on`、`menu`、`field`，以及聚焦色 `focus`。只在有控件真正读取时才新增角色。
- **`Theme.faces: Option<Faces>`**：目前只有 Aqua 提供（`design::aqua::faces()`）；`None` 的主题保持 rune-kit 原有绘制，快照不变。

控件读取方式：
- `design::bubble_surface`：Aqua 主题下挂载 `fx::aqua_bubble`（`MARK_AQUA_BUBBLE`），由 WGSL SDF 一体绘制气泡主体、经典小尾巴（`!run.before`）与投影；其余有表面主题按 `faces.bubble(mine)` 绘制，无表面主题为扁平底色加 `0.5pt` 描边。
- `design::PushButton`：外层为无样式框，先放钉满四边的表面层（键 `face`、无障碍隐藏），再放 rune-kit 按钮本体。按钮本体使用主题内部的 `face_kit`（主按钮/中性按钮底色透明、清空按钮阴影、圆角与悬停/按下色取自表面），因此焦点环与交互状态仍由 rune-kit 负责。禁用时表面层整体 50% 不透明。由 `client/tests/design_system.rs` 的 `faced_buttons_keep_their_key_label_and_focus` 锁定。
- `design::ToggleSwitch`：与 rune-kit `Switch` 同一套构建方法（`label` / `hide_label` / `disabled` / `on_toggle` / `key`），用主题 `build(t)`。无表面时就是 rune-kit `Switch`。有表面时改为自绘：rune-kit 的滑块在它自己的轨道里移动，表面无法垫在下面。自绘版固定为参考稿尺寸，轨道 44×24 取 `switch_on` / `switch_off`，滑块 20pt 取 `knob`，内缩 2pt，随 `kit.motion.control` 滑动。角色 `switch`、`checked`、标签、焦点环以及 `control` / `thumb` 键与 rune-kit 一致，由 `switches_keep_role_and_label_and_slide_their_thumb_on_every_preset` 锁定。
- `design::Segmented`：等宽分段（rune-kit 的 `fit`），构建方法为 `new(labels, selected)` / `label` / `on_pick` / `key` / `build(t)`。无表面时就是 rune-kit 的 `SegmentedControl`。有表面时把各段拼成 24pt 高的胶囊：两端圆角，相邻段共用 1pt 分隔线，选中段取 `segment_on` 并用白字（`text_contrast`），其余段取 `segment`，悬停与按下色取自表面。角色 `radiogroup` / `radio`、标签和 `segment{i}` 键与 rune-kit 一致。选中项直接换面，不像 rune-kit 那样滑动指示块。由 `segmented_controls_keep_their_radios_and_pick_on_every_preset` 锁定。
- `design::PopUpButton`：rune-kit `Select` 的 `Field` 外观，构建方法为 `new(key, options)` / `width` / `label` / `placeholder` / `current` / `open` / `invalid` / `on_toggle` / `on_close` / `on_choose`，再调用 `build(t, layer)`；也可以用 `trigger(t)` 只取字段，交给 `Combobox` 作触发器。无表面时就是 rune-kit `Select`。有表面时自绘参考稿的弹出按钮，字段 28pt 高、圆角 6，取 `segment` 表面，右端是 `segment_on` 果冻箭头框。展开的列表铺在 `menu` 表面上（白底、灰边、柔和投影），选中项打勾；指针悬停或键盘聚焦的行亮起 `segment_on` 果冻条并转为白字：每行是 `hover_group`，内含一层 `group_opacity(0, 1)` 的果冻，文字用 `group_color`。键名、角色、Esc 与点外部关闭、焦点回到触发器都与 rune-kit 一致，由 `a_select_opens_chooses_and_closes_alike_on_every_preset` 对两种主题逐项比对。模型选择器的搜索弹层仍是 rune-kit `Combobox` 原样，只有它的触发器换成了果冻字段。
- 文本框（`rune_kit::TextInput`）用 `design::Themed` 的 `.themed(t)` 构建，代替 `.build(k)`。rune-kit 只从 token 绘制文本框外壳（`bg_base` 填充、`radius.md` 圆角、聚焦时撤掉的输入阴影、`border_focus` 聚焦描边），所以无需自绘：有表面时改用主题的 `field_kit` 构建，这份 kit 由 `field` 和 `focus` 派生。`field` 的描边改成输入阴影里的 1pt 内环，再叠上它自己的内阴影；悬停不再变色；聚焦描边用 `focus`。另外用 `focus_within_ring(3, 0)` 在框外加一圈 70% 的 `focus` 光晕，对应参考稿的白色凹槽和蓝色聚焦光晕。无表面时等同于 `.build(&t.kit)`。由 `text_fields_take_typing_alike_on_every_preset` 锁定。Chat 输入胶囊是自绘的，不在此列。
- `design::AlertToast`：通知（toast），构建方法为 `new(key, title, tone)` / `detail` / `action(key, label, f)` / `on_close`，再调用 `build(t)`。无表面时就是 rune-kit `Toast`，图标按 `Tone` 着色（`domod-down` 与旧版逐字节一致）。有表面时画参考稿的 Alert 面板：`Faces::notice(tone)` 按语气取 `note`（蓝，`Pass` 等）、`caution`（黄，`Attention`）或 `stop`（红，`Danger`）三种表面，各带两段渐变、染色描边、顶部白色内高光和浮起投影；标题与说明用表面的 `ink` 并带白色浮雕，图标用 `accent`。键名与角色同 rune-kit（`status`、以标题为名，`top/close`、`actions`）。所有通知由 `shell::toasts` 收进右上的 `toast-region`，叠在对话框之上：domod 不可达、设置写入结果（`settings-notice`：无事可做的「Saved」5 秒后自行消失，仍需重启的提醒留到关闭）、以及无字段可挂的写入错误（`settings-error`）。setup 指引、字段错误指引与加载失败仍留在设置页内。
- 卡片与容器遵循一条规则：**卡片浮起，装卡片的容器下沉**。有表面时 `surface_card`（Agents/Settings 分区、任务卡、日程卡）与票据卡（Inbox、Chat 决策卡）取 `card` 表面：白色渐变、`#aeb3bc` 灰边、柔和投影、顶部白色内高光，取自参考稿 code block 与 dialog 的顶线。票据卡底部的操作条取 `bar` 表面（参考稿标签按钮的浅色金属，只描顶边）。看板列与卡片里嵌的分组（`design::inset_group`，如队友卡）取 `well` 表面（参考稿 tab 面板：冷灰、深一号的描边、顶部内阴影）。任务卡要用 `clip_rounded` 把图片产物和 Pixel Glow 光效裁在圆角内，而裁剪会吃掉自身投影，所以任务卡用 `design::lifted_card` 构建（裁剪，只留内高光），返回前用 `design::lift` 包一层只负责投影的外框；无表面时 `lift` 原样返回。无表面时三者都与旧版逐字节一致。`aqua_cards_wells_and_bars_keep_the_text_floors` 锁定三种表面每一档渐变上的正文、次要文字与失败行对比度，`cards_lanes_and_groups_keep_their_keys_and_roles_on_every_preset` 锁定各主题键名与角色一致。
- Settings 对话框在 Aqua 下是参考稿的 Window，不是 Dialog：Preferences 在 Mac OS X 上一向是带标题栏的窗口，Dialog 的无标题栏面板留给将来的确认/警告框。`window` 表面是窗口内容灰 `#f4f5f8`、深色 1pt 外环与两层大投影（代替 overlay 投影），`titlebar` 表面是金属标题栏渐变、顶部白线与底部发丝线，标题居中、半粗、`#43484f` 并带白色浮雕。标题栏由 `design::title_bar(t, title, radius)` 构建，无表面时仍是左对齐标题行。不画红黄绿交通灯：应用窗口已有真的，关闭仍由 ✕、Esc 与点外部完成。参考稿标题栏的细条纹未做：条纹特效不透明，会盖住渐变与高光。由 `the_settings_window_keeps_its_parts_on_every_preset` 与 `aqua_window_title_and_body_keep_the_text_floors` 锁定。

已知限制：浮雕只是不带模糊的错位文字；rune 只有线性渐变，参考稿滑块的径向高光画成自上而下的渐变；rune 没有文字阴影，果冻按钮白字无描影；画廊里强制 `State::Pressed` 用 `over()` 叠色，比真实按下（`press_over`）略深。

---

## 6. 无头视觉自验与后厨 `teammate` 护栏

修改 `client/` 任何界面或 `design.rs` 后，必须经过以下闭环：

1. **活体画廊与场景检查**：
   ```bash
   cd client
   cargo run -- --snap /tmp/design-dark.png --scene design-system --theme dark
   cargo run -- --snap /tmp/design-light.png --scene design-system --theme light
   ```
   如需核对主对话、内联产物、Tasks 四列看板或 Settings 弹窗，可使用 `--scene fixture`、`task-artifacts`、`tasks-board`、`inbox`、`agents`、`settings-computer`、`settings-vault` 检查；针对 `PixelGlow` 预设可使用 `--scene pixel-chat`、`pixel-busy`、`pixel-tasks`、`pixel-gallery`；针对 `Aqua` 可使用 `aqua-chat`、`aqua-busy`（输入框有字，发送为蓝色凝胶）、`aqua-browsing`、`aqua-gallery`，`aqua-reply`（回复展开逐帧）与 `aqua-cjk`（中文用户消息与带 Markdown 的中文回复）。动效可用 `--scene motion-reply`（在夹具上按时间注入 `Activity` → 三段 `Typing` → `domo` 记录）配合 `--out DIR --frames N --fps F --start S` 逐帧导出回复展开；发送动效用 `--script` 回放点按输入框、键入与回车。**禁止将临时 `.png` 提交或覆盖 `client/fixtures/shot.png`**（`a9.rs` 依赖该夹具的 `800×520` 尺寸）。
2. **禁止双轨 Token**：`client/` 业务代码不得引入 `rune::tok` 或散落的硬编码 `oklch(...)`、魔法字号和魔法间距；新元素颜色、圆角、间距必须从 `design::{Theme, space, layout}` 与 `t.kit` 读取。
3. **无头测试契约**：所有可交互控件必须保留稳定的 `.key(...)` 与可访问 `.label(...)`（例如 `reply:<decisionId>`、`stop:<taskId>`、`continue:<taskId>`、`artifact:<scopeId>:<index>`、`vault-status:<name>`），且主夹具的关键按钮必须在 `900×720` 默认窗口首屏可点击。
4. **运行完整测试与静态检查**：
   ```bash
   cd client && cargo test && cargo clippy --all-targets -- -D warnings
   ```

</details>
