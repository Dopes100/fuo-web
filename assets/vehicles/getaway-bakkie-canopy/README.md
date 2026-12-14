# FUO Getaway — white 4×4 double-cab bakkie with canopy

An unbranded vehicle asset for the **4×4 Double Cab Bakkie** Getaway category (shown in the app as Ford Ranger, Toyota Hilux, Isuzu D-Max, VW Amarok or similar).

| File | What it is |
|---|---|
| `getaway_bakkie_canopy.glb` | glTF 2.0 binary model, in metres, front facing −X, Y up. 125 meshes, ~32k triangles, 17 named PBR materials (`paint_white`, `glass_tint`, `led_white` …). Opens in Blender, three.js, `<model-viewer>`, Expo `expo-three`. |
| `getaway_bakkie_hero.webp` | 960×520 transparent app render, 3/4 front-left, the same framing as the other FUO car images. Also in `apps/mobile/assets/cars/getaway_bakkie.webp`. |
| `getaway_bakkie_side.webp`, `getaway_bakkie_rear.webp` | Side and 3/4 rear renders for the vehicle detail page. |
| `source-scene.html`, `render.cjs` | The procedural three.js source and the headless renderer that produced the files. Change dimensions or colours there and re-run. |

Details modelled: four-door double cab, raked windscreen, black B/C pillars, secure hard canopy with tinted side windows, rear glass door with handle and roof rails with cross bars, black fender flares, side steps, gloss grille with silver bars, the FUO LED light line across the nose, fog lamps, silver skid plate, tail lamps and step bumper, 6-spoke alloys on all-terrain tyres. No badges, logos or number plates.

**Honest status:** this is a procedural model built in code, clean and correctly proportioned but simpler than the photo-real renders used for the other FUO classes (no panel curvature, interior or tyre tread). For the production app store screenshots, give the `.glb` to a 3D artist to refine surfaces and re-render with the same camera and lighting.

Re-render (needs Node, Chromium and Playwright): `npm i three@0.171.0 && node render.cjs hero,side,rear 2 glb`
