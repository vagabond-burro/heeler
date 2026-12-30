# Adjustments tab

![Adjustments tab icon](../assets/icons/tab-adjustments.svg)

Adjustments is the Develop stage. It builds a nondestructive processing chain for the active photograph. The same operations appear as nodes in Graph.

![Adjustments panel](../assets/screenshots/adjustments-panel.png)

## Sections

Alphabetical here, which is the order the guide's sidebar takes from this list. The panel itself keeps workflow order, source to geometry, top to bottom.

- [Black and White](black-and-white.md)
- [Color](color.md)
- [Color Bend](color-bend.md)
- [Color Checker](color-checker.md)
- [Color Tune](color-tune.md)
- [Color Wheels](color-wheels.md)
- [Curves](curves.md)
- [Depth Lighting](depth-lighting.md)
- [Depth Map](depth-map.md)
- [Depth of Field](depth-of-field.md)
- [Detail](detail.md)
- [Exposure](exposure.md)
- [Fog](fog.md)
- [Geometry](geometry.md)
- [Grain](grain.md)
- [Grid Warp](grid-warp.md)
- [Halation](halation.md)
- [Lens](lens.md)
- [Lens Character](lens-character.md)
- [Lens Flare](depth-lighting.md#lens-flare)
- [Levels](levels.md)
- [Noise Reduction](noise-reduction.md)
- [Print](print.md)
- [Recolor](recolor.md)
- [Shape Warp](shape-warp.md)
- [Sharpening](sharpening.md)
- [Skin Softening](skin-softening.md)
- [Sky Rescue](sky-rescue.md)
- [Source](source.md)
- [Tone Equalizer](tone-equalizer.md)
- [Vignette](vignette.md)

## The panel lists what the photograph has

Adjustments lists the sections in the photograph's graph, and nothing else. A section is a node in the graph: the panel lists the nodes in the order the graph runs them, top to bottom from the Source to the Output, so the panel and the [Graph workspace](../graph/README.md) are two views of one thing and cannot disagree. A photograph you have not touched lists Source, Color and Exposure; a section you have never used is not in the way.

- **Add** a section with the **+ Add** button above the list, or `Shift+Space`. See [Adding a section](#adding-a-section).
- **Switch a section off** with its switch. Off bypasses its node and leaves the section where it is, with its settings, so before and after can be compared.
- **Delete a section** by right-clicking its header and choosing **Delete**. Its node leaves the graph and its settings go with it; Undo brings both back. Deleting the node in the Graph workspace does the same thing and takes the section out of the panel. Source cannot be deleted.
- **A node added in the Graph workspace** appears here as a section, whatever kind it is. A kind that has no section of its own gets a plain one under the node's name, with the sliders the node has in the graph's inspector, a switch, a reset, and **Open in Graph** for its wiring and anything a slider cannot hold.
- **Two nodes of one kind are two sections**, such as **Curves** and **Curves 2**, each with its own controls. If that looks odd, it is what the graph holds.
- **Other Nodes**, at the foot of the list, appears when the graph branches: the panel lists the main chain from Source to Output, and a node off that chain (a mask wired in by hand, a second picture feeding a Merge) is named under Other Nodes. Click a name, or **Open Graph**, to go to it in the Graph workspace.

Color Sets is listed below Recolor when the photograph has both, and Lens Character rides below Depth of Field.

Photographs edited before this version open looking the same, with every section they use in the list: a section that is on, or was edited and switched off, has a node and so is listed.

## Adding a section

**+ Add**, or `Shift+Space` in Develop, opens a popup over the window that lists every section Heeler has, grouped under Tone, Color, Detail, Depth and optics, and Geometry, each with a line saying what it does. It works like **Find a Node** in the Graph workspace and uses the same key: start typing to narrow the list by name, group or description, move through it with the arrow keys, press Enter to add the highlighted section, and press Escape or click outside to close it. The key can be changed in **Preferences > Hotkeys** (**Add a Section…**).

The new section goes into the graph at the place in the chain its kind belongs, switched on, opened, and scrolled into view. It is one undo step and marks the photograph edited.

An entry for a section the photograph already has reads **Add another** when a second of the kind can be added (Exposure, Color, Levels, Curves, Tone Equalizer, Color Wheels, Color Tune, Color Bend, Recolor, Color Sets, Vignette and Grain); the second goes after the first and is listed as a section of its own (or adds another set for Color Sets). The other sections are one to a photograph and read **In the photograph**.

Anything that reaches for a section the photograph does not have adds it: a preset or node recipe that carries it, a paste of another photograph's settings, an edit arriving from a linked photograph, and [Find a Control](../menus.md) or the assistant pointing at one of its controls.

## The Default Graph

What a photograph opened for the first time starts with is your **Default Graph**, set in **Preferences > Interface > Default Graph**. It has two columns. The left column, **In the Default Graph**, is what every new photograph starts with, switched on at neutral settings. The right column, **Not included**, is every other section, by name. Bring a section across with the arrow button on its row, or drag it by its handle; a section brought across by its button goes to its own side of the Tone Profile row: just above the row, after the sections already there, or, for Levels, Curves, Print and Sky Rescue, to the end of the column. Heeler's own Default Graph is Source, Exposure, Color and the Tone Profile (note that this shipped default keeps Heeler's original Color-before-Exposure order, described below); **Reset** below the columns puts it back. Source is always there, and always first.

The left column is also the order. Read top to bottom, it is the order a new photograph's graph runs its sections in and the order Adjustments lists them. Move a row with its up and down arrows, or drag it by its handle to another place. Three things hold wherever you put a row:

- The **Tone Profile** row is the tone profile every graph has. It moves like any other row and cannot be taken out, and it runs where you put it. Sections above it work on the scene's light; sections below it work on the finished picture. Levels, Curves, Print and Sky Rescue are made for the finished picture, so one of those brought across by its button goes below the row, after any already there; every other section belongs above it and goes there. Exposure below the row, for example, brightens a picture whose highlights have already been rolled off, so they clip sooner. You may still put a row on either side: one on the unusual side says **Usually above Tone Profile** or **Usually below Tone Profile** on its row, and a line under the columns names them.
- Depth Map stays above Depth Lighting, Fog and Depth of Field, which read its plane. Put it below one of them and it moves back above.
- Heeler's own default is the exception to the order: with Exposure, Color and the Tone Profile alone in the left column, in that order, a new photograph keeps the graph Heeler has always given it, which runs Color before Exposure. Any other list runs in the order it shows.

Each row in the left column also says **Expanded** or **Collapsed**: how that section starts in Adjustments. Click it to change it. It holds while a photograph is unedited, so opening an unedited photograph, or resetting one, folds the Default Graph's sections this way; once you edit a photograph its folds are your own. **Reset** puts every section back to Expanded.

The order sets where a section starts in a new photograph. **+ Add** on a photograph puts a section at Heeler's own place for it.

The Default Graph applies to photographs opened for the first time and never to one that already has edits. An unedited photograph you have opened before takes the current Default Graph the next time you open it. **Edit > Reset all edits** puts a photograph back to it.

## Section gestures

Click a section title or its chevron to open or fold it. Option-click (Alt-click on Windows) sends every section in the list the same way. Option-Shift-click (Alt+Shift-click on Windows) narrows that action to sections with the same on/off state as the clicked section. Right-click a section's header for its menu: **Delete**, and inside a link the override.

**View > Expand All Sections** and **View > Collapse All Sections** provide the same bulk opening and folding. Find a Control finds both commands, and **Preferences > Hotkeys** can assign them keys. Folding and opening are layout changes, never undo steps between edits. Color Sets and Lens Character keep their separate companion-panel folds.

## Overrides inside a link

When the open photograph is [linked](../menus.md#photo) to others, right-click a section header and choose **Override for this photo**. An overridden section is this photograph's own in both directions: another photograph's edits to it never land here, and edits made to it here never travel to the others, while everything else in the link keeps flowing. The whole section wears a dotted orange outline. Right-click a single dial for the same at the dial's size, and the dial wears the outline. **Remove override** from the same menu. Overrides belong to the photograph and are saved with its edits.

## Scopes

The panel above the sections shows the scopes: histogram, RGB parade, waveform, vectorscope, chromaticity, the harmony wheel, the line profile and the relief, with a channel row for the histogram and a pop-out button for a larger window. The readout under the plot names what is under the cursor, and the arrows at the right report the share of the frame clipped to pure black and pure white.

The button at the readout's left, a small histogram wrapped in a marquee rectangle, scopes them to the current selection: with it on, every scope reads the selected region only, and the readout says so. It waits disabled until a selection exists; any selection works, drawn or smart. Turn it off to read the whole frame again.

### Line profile

The line profile shows brightness along a path you draw. Choose it in the scopes, then use its buttons and its radius:

- **Draw** (a path of dots) places a new path: click a point at a time across the photograph, and double-click or press `Enter` to finish. Drag instead of clicking to lay a straight line down in one stroke. `Esc` puts Draw away.
- **Edit** (squares on a line) changes the path: drag a point to move it, **Option-click** (**Alt-click** on Windows) a point to take it out, and click on the path between two points to put a new one there. A path keeps at least two points. `Esc`, `Enter` or the button again ends editing.
- **Clear** (an ×) takes the path away.
- **Band** (a line with a wide shadow) shows in red what the profile reads: the path, and the radius each side of it.
- **Radius**, the number after the buttons, is how far each side of the path the profile reads, in the photograph's pixels. At **0** it reads the pixels under the path. At **5** it averages five pixels on each side, which calms grain and noise when you are reading broad tone. Drag the number sideways or click it and type; the arrow keys step it by one, ten with `Shift`.

The plot runs from the path's first point at the left to its last at the right, evenly by distance along it, with brightness up the side and a small tick at the foot for each corner. The channel row picks what it traces: **LUM** for brightness alone, **RGB** for the red, green and blue traces with brightness over them, or a single channel. Drag across a sky to see how evenly it falls off, along a face to see the light wrap around it, or across an edge to see how sharp the step is. The profile reads the frame on screen at its own size, so for the finest detail, such as a sharpening halo or single pixels of grain, zoom in: at a fitted view the frame holds fewer pixels than the photograph.

Point at the plot and a ring marks that place on the path in the viewer; point along the path in the viewer and the plot marks it, while the status line at the bottom of the window gives how far along it is and its levels. Where the path crosses the empty edge of a warp, the trace breaks rather than dropping to black. The path reads the whole frame the other scopes read, including a probed node's output; the selection button is not there, since a path is not a region, and the path's buttons and radius sit in its place at the bottom left.

The path, its radius and the band are only a view: they are not part of the edit, so they never reach a Take, the history or an export, and they stay put as you move between photographs so two can be read along the same path.

### Relief

The relief lays the photograph flat and raises each pixel by one measure of it, so the picture is its own graph: where the other scopes show how the levels are spread, this one shows where in the frame they sit. It follows the edit as the other scopes do, and reads the selection only when the selection button is on.

The row over the plot chooses what is drawn:

- **Height from** is the measure: **Luminance**; **Peak**, the highest of the three channels, which is the one that clips first; **Saturation**; **Hue**; **Warm / Cool**, red against blue; or **Red**, **Green** or **Blue** alone.
- **Draw as** (a hill) steps through a lit **Surface**, **Ridges** drawn along the rows, and **Points**, one a pixel. Click it for the next.
- **Detail** (a mesh) steps through **Draft**, **Normal** and **Fine**: how many heights the mesh takes across the frame. Fine shows more in the pop-out window, where the scope has more of the photograph to read.
- **More** opens the rest, and **Less** puts it away. The choice and every setting are remembered.

Turn the view with a drag. **Shift-drag** or a right-drag slides it, and the wheel zooms. From the keyboard, Tab to the plot: the arrow keys turn it, **Shift+arrow keys** slide it, `+` and `-` zoom, and `Home` resets the view. A click on the plot leaves the keyboard with the app, so its shortcuts keep working. A double-click makes the point under the pointer the center the view turns around. Point at the relief and the status line at the bottom of the window gives that pixel's red, green and blue, its measure, and how far across and down the frame it is.

Under **More**:

- **Height** is how tall the full scale stands, **Shading** how much the slopes are lit from one side, and **Smooth** averages each height with its neighbors so noise and fine texture give way to the broad shape. **Option-click** (**Alt-click** on Windows and Linux) a slider to put it back.
- **Range** stretches one part of the scale to the full height, so small differences inside it show; the reading keeps the true value. Drag the handle at either end of the strip. On **Hue** the strip is the color circle, and taking the first handle past the second runs the range through red. On **Warm / Cool**, and with **Change** on, the middle stays where it is and one reach is set either side of it. Option-click the strip for the whole scale again; choosing another measure does the same.
- **Plane** stands a see-through plane at one level of the scale: what rises through it is above that level, and what shows tinted under it is below. **Band** stands a second, and only what lies between the two keeps its color.
- **Ramp** colors by height in place of the photograph's own colors. **Clip** marks pure white in red and pure black in blue. **Lines** draws a contour at every tenth of the scale. **Stops** runs the scale in stops around middle gray, six under it up to pure white, for the measures that are levels of light; the planes, the range and the reading speak in stops with it, and Lines falls on every stop.
- **Change** raises each pixel by how far the edit moved it from the original, for the measure chosen: the middle of the scale is no change, above it lifted and below it lowered. With Ramp on, lifted reads amber and lowered blue.
- **View** steps through **Perspective**, **Top**, **Front** and **Side**. The last three are drawn without perspective: from the top the frame is a map of its heights, and square on from the front or the side the relief reads as a waveform by column or by row. Turning the view by hand brings perspective back.
- **Pick Center** makes the next click on the relief the center the view turns around, **Center 0, 0, 0** puts it back at the middle of the photograph, the eye shows or hides its orange mark, and **Reset View** returns to the opening view.

Each button's name comes up as a tooltip, and the status line says what it does.

Click a point on the relief to mark it: a white mark stands there, and a ring shows the same pixel on the photograph. Click the mark, or anywhere off the relief, to clear it. Going the other way, the pixel under the pointer on the photograph is marked on the relief in blue. In the pop-out window the scale at the back corner is numbered.

The relief needs the computer's graphics card, and says so in place of the plot where it cannot be drawn. Like the line profile's path, its view and its mark are only a way of looking and are not part of the edit.

### Reading the histogram as ink

The histogram can show the photograph as cyan, magenta and yellow ink instead of red, green and blue light, the way [Curves](curves.md#rgb-and-cmy) does. It is a way of looking: nothing about the photograph changes.

**Option-click** (Alt-click on Windows and Linux) the **RGB** chip of the histogram's channel row to turn it into **CMY**, **C**, **M**, **Y** and **LUM**, and Option-click **CMY** to go back. With the chip focused, Option+Enter or Option+Space does the same (Alt on Windows and Linux). C shows the red channel as ink, M the green and Y the blue, each flipped left to right so the axis runs from 0% ink (paper) at the left to 100% ink at the right, the way the CMY curves read. **CMY** draws all three inks together: where cyan and magenta overlap it reads blue, cyan and yellow green, magenta and yellow red, and where all three agree it reads white. The readout gives the ink, for example `ink 34% · C 1.20% · M 0.80% · Y 2.05%`. **LUM** is the luminosity histogram on the light axis in both views. Picking C and going back to RGB leaves R picked.

The scopes read the picture in the color space the canvas is showing ([Preview color](../image-viewport.md#preview-color)): Display P3 on a screen that has it, sRGB otherwise. The clipping figures mean the same in both views: ▼ is the share at pure black and ▲ the share at pure white. On the CMY view, where black sits at the right as 100% ink, ▲ comes first so each figure is on the side of the plot its pixels are on. The choice is remembered and shared by the panel and the pop-out window.

## Section switches and targets

An off switch bypasses the section while keeping its values, and the section stays in the list. With Heeler's own [Default Graph](#the-default-graph), Exposure and Color are in a fresh photograph and every other section is added with **+ Add**, so an untouched photograph's graph holds five nodes and nothing else. Adding a section, or switching one on or off, counts as an edit, marks the photograph edited, and can be undone. A section's switch reads on only when one of its nodes is in the graph and live.

A small **Export** checkbox sits beside the switch of every standard Develop section but Source, the same box a Finish layer's row has (plain graph-node sections do not carry one; use an Export Layer node in the Graph workspace for those). Ticked, the picture as it leaves the section writes into every TIFF or EXR export as a layer of its own, named after the section; Depth Map's writes the depth map. The [export chapter](../export.md#export-layers) has the details.

With an adjustment layer selected, the box on a section that edits the layer belongs to that layer: ticked, the export carries the picture as that section leaves it on that layer, with the layer's edit applied through its mask, named for both, such as `Sky Exposure`. Each layer has its own boxes, apart from the ones on Base; a renamed layer renames its exports, removing the layer removes them, and a duplicated layer starts with its boxes clear. To export the layer's mask itself, use **Export Mask as Layer** under its Depth mask.

Most sections can target a selected adjustment layer, and an icon in the section header says which: two stacked sheets for a section that edits the layer, a globe for one that applies to the whole photograph. Sharpening, Skin Softening, Tone Equalizer, Color Tune and Recolor all follow a layer's mask. Noise Reduction and Sky Rescue are recipes built from several nodes and remain whole-photograph operations.

## Auto, reset, and pickers

Where present, **Auto** analyzes the active photograph and sets that section. Reset controls return the section to neutral values; the Tone Profile resets to the shipped look. Eyedropper and pick controls move work into the image viewport; the active pick is labeled there. Every slider and choice says what it does in the status bar when the pointer rests on it, the Source dials included.

## Curves and graphical controls

Graphical editors use direct manipulation. Drag points or bands to shape the result. Channel chips select which component is edited. For standard curves, `Cmd` (`Ctrl` on Windows)-click removes a non-endpoint point. Pickers can sample the photograph and place or select the relevant tone or color.

## Local adjustments

![Develop layer opacity and mask export controls](../assets/screenshots/develop-mask-export.png)

Use **Layer > New Adjustment Layer…** to create a masked Develop adjustment. Range, radial, linear, brush, selection, smart, and object masks limit the adjustment (an object mask reads the objects a render named in its own OpenEXR, by name or by clicking them). These are different from Finish adjustment layers: Develop layers live in the adjustment chain; Finish adjustment layers are stacked with pixel and fill layers.

A new adjustment layer starts with no sections. With the layer selected, Adjustments lists the sections that layer has, and **+ Add** puts one on the layer: its own copy of the section, behind the layer's mask, switched on. Add what the layer needs (Exposure, Curves, Color and so on); each layer has its own list. Sections that belong to the whole photograph (Source, Geometry, Lens and the others without a layer icon) stay listed and are offered in Add only with Base selected. Deleting a section from a layer takes that layer's copy out of the graph.

Each adjustment layer's row carries a dot that switches the layer off and on. Off bypasses the layer's exposure and every tool behind it while its mask and settings stay, so the row dims and the photograph reads as if the layer were not there; the next click brings it back exactly as it was. A slider moved while the layer is off lands and waits rather than switching one node back on.

Click a layer's name to select it and open its block of controls under the list. Click the selected layer's name again to fold its block away, and once more to open it; selecting another layer opens that layer's block.

**Opacity**, at the top of the active layer's block above its mask, sets how much of the layer's edit comes through, from 0 to 100 percent. It works on top of the mask: at 50 the layer gives half its effect wherever the mask lets it through, and half of that where the mask is half on, for every section that edits that layer, not only its Exposure. At 0 the layer changes nothing while its mask and settings stay. Fit, 1:1 and the export agree. The Show mask eye still shows the mask itself, not the mask scaled by the opacity, so you can judge where the layer reaches separately from how strongly. Opacity travels with the layer: Duplicate, Takes, Copy and Paste Edits, linked photographs, undo (one step per drag) and the saved edits all carry it, and a layer from before this version reads 100. The same slider sits on the layer's node in the graph inspector, where the node's Opacity row used to say n/a.

A range mask's panel shows a histogram of the photograph along whichever axis the picker targets, luma or hue, with the mask's window over it. The picker row is an eyedropper, the three sample modes Set, Widen and Narrow, and the two targets, all as icons with their names in the status line.

Every mask carries a **Depth mask** block under Invert mask. Switched on, the layer's mask is multiplied by the photograph's depth map read as the eye shows it: white, the nearest point, takes the layer's full effect, black, the farthest, takes none, and the grays in between take their share. A range layer with Depth on therefore affects what is in its range, most where it is near. Under the switch sits the same histogram widget the Levels section has, drawn over the depth map's own histogram, with the three handles: drag **Black** up and the depths below it take nothing, drag **White** down and the depths above it take the full effect, and **Gamma** bends the depths between. **Invert depth** reads the result the other way, the farthest taking the full effect, for this layer alone: another layer's depth mask is untouched. The eye beside the switch shows the depth map itself. **Option-click** or **Cmd-click** (**Alt-click** on Windows) on it shows this layer's own mask instead as a red tint over the photograph, so you can watch which parts of the picture the layer reaches while you drag the Levels handles; the tint follows every handle as it moves. Where the mask is white the photograph takes the tint at the overlay opacity (50 percent unless you change it), where it is middle gray half that, and where it is black none, measured on the mask as the black and white view shows it. Option-click (Alt-click on Windows) again for the black and white mask. The red overlay is the same one flavor the layer's Show mask eye switches, so choosing it on either chooses it for both, and its color and opacity are the **Mask overlay color** and **Mask overlay opacity** preferences under Editing & Brush.

**Band: one slice of depth.** Levels is a ramp: it can say "nearer than here", but a subject in the middle distance would also bring in everything in front of it. Above the histogram, **Ramp | Band** switches the block to a Band instead, so the layer takes the effect on one slice of depth and eases off nearer and farther. The quickest way in is the eyedropper beside the eye, on the Depth mask row: click it, then click the subject on the photograph. The Depth mask switches on in Band mode, centered on the subject's depth, read from a small patch around the click so an edge or a strand of hair doesn't land on the background. **Shift-click** more points to widen the slice until it takes them all in; the picker stays armed while you Shift-click, and a plain click or `Esc` puts it away. In Band mode the histogram shades the slice. Drag the middle mark to move it, an inner mark to widen it, or an outer mark to set how gently it falls off; a press anywhere else centers the slice there. **Center**, **Range** and **Falloff** below it can also be typed or dragged: Center runs from 0, the farthest point in the photograph, to 100, the nearest; Range is how far each side of Center takes the full effect; Falloff is how far beyond that the effect eases to none, 0 being a hard edge. **Invert depth** works on the Band too, taking everything but the slice. **Ramp** brings the Levels back as you left them.

Every layer's mask keeps its own Band. The depth map is one for the photograph, but each layer reads its own slice of it, so one layer can brighten a person in the foreground while another sharpens a building in the middle distance. Depth alone can't separate two things at the same distance, a person beside a tree: shape the layer's own mask around the one you want, a radial or a brush, and the Band trims it to that distance. The depth map's values are relative to each photograph, 0 its farthest point and 100 its nearest, so a Band saved in a preset lands at the same relative depth on another photograph.

What a mask eye shows, black and white or red, is the mask the adjustment actually uses: the layer's mask (or a Color Set's range) multiplied by its Depth mask when that is on, with its Levels and both Inverts, the very values the adjustment is multiplied by, at Fit and at 1:1 alike. Switching the Depth mask on darkens the view exactly as much as it narrows the adjustment, once. The Option-click on the depth eye is only a shortcut to the same view: it lights the layer's Show mask eye (or the set's eye), not a second picture. One rule settles which view has the frame. A mask eye stays on until you press it again: the Depth mask switch, its Levels, Invert depth and the depth eye never put it down, and the frame follows each change. A plain click on a depth eye shows the depth map over the mask while the mask eye stays on, wearing the warning color and saying View depth is showing instead; turn View depth off and the mask is back. Turning a mask eye on puts View depth (or the halation, separation or zone view) down, since the mask is then the newest thing you asked to see. The first layer to ask computes the map, which the [Depth Map](depth-map.md) section tunes for every depth user at once.

The mask button in the mask's header, just before the reset, turns the layer's mask off without losing it: the layer applies everywhere at its Opacity, Depth mask included, and the button wears a red slash. A click (or a **Shift-click**, the Finish layers' gesture) turns it back on with the mask, its strokes or clicks and its Depth settings exactly as they were. **Layer > Disable Layer Mask** does the same for the active adjustment layer while the Adjustments tab is showing, and reads **Enable Layer Mask** while the mask is off. A brush layer can still be painted while its mask is off; the strokes show once it is on. The mask eye shows a mask that is off as white, and Export Mask as Layer writes the Opacity everywhere. One undo step per toggle, saved with the edit.

Directly below the Depth mask block, whether the Depth mask is on or not, sits **Export Mask as Layer**. Ticked, a TIFF or EXR export carries the layer's mask as a gray layer named after the layer, such as `Range 1 mask`: exactly the weight the layer's adjustments are applied through, which is its mask times its Depth mask (Levels and Invert depth included) when that is on, times its Opacity. A brush layer not painted yet writes its Opacity everywhere. The same box sits on the layer's node in the graph inspector, and both show one Export Layer node, `Range 1 Mask Export Layer`, hung off the layer's mask card. It follows a rename, goes when the layer is deleted, and starts clear on a duplicated layer; each tick is one undo step. See [Export](../export.md).

In the graph the depth arrives by wire, from the Depth Map node's depth output to this node's **depth** input, and asking for depth here adds the wire. With no wire the scene reads as flat, every depth the same, and a Develop section that is asking says NO DEPTH MAP. See [Depth Map](depth-map.md).

A layer's mask stays on the scene when you crop again, change the crop's ratio or turn it: brush strokes, selections, a radial's oval and a linear gradient's line all move with the photograph, and brush sizes and feathers keep their size on it. See [Masks after a crop](../finish/masks-selections.md#masks-after-a-crop).

A radial or linear mask's panel ends with a **Lines** row: the gizmo over the photograph (the radial's outline, the linear's gradient line and its two dashed span edges) draws in white, and the swatch beside **Lines** opens a color picker for another color. It is the same setting Grid Warp and Shape Warp use for their lines. How thick the gizmo draws is the **Thickness** row beside it, the same row Shape Warp has: the **Shape outline thickness** preference under Interface sets it for every photograph and ships at 2 pixels, the number here sets it for this photograph alone, every overlay's lines at once, and is kept with the photograph as a view setting rather than an edit (nothing is marked edited, and Undo leaves it alone); **Preference** hands it back. Both rows are on the mask's node in the Graph inspector too.

## Color Sets

Color Sets is a section like its neighbors: its header collapses every set at once, the count of sets rides on it, and to the right sit the add button, a reset that removes every set in one undo step, and a switch that runs every set's grade together. Each set keeps its own drawer and its own eye, so one set can be judged on its own while the switch compares the whole family against nothing. At the foot of every set's drawer sits a **Depth mask** block, the one a layer's mask carries: switched on, the set's range is multiplied by the depth map, with the Levels widget over the map's histogram, its falloff handles included, and an Invert, both this set's alone. Its eyedropper and **Ramp | Band** switch work as a layer's do, so a set can take one slice of depth, picked on the photograph. Its eye takes Option-click the same way, showing the set's range with its depth applied as the overlay through the set's own eye. The set's eye shows what the set changes: its range times its Depth mask when that is on, in either flavor, and it stays on while you switch the Depth mask or move its Levels.

An Export Layer node inserted by hand between two tools on the same adjustment layer travels with that layer when duplicated and is removed with it. The picture stays connected through those tools. A section checkbox instead creates an export branch, which never replaces the picture path.
