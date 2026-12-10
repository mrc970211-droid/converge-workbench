// Geometry adapted from the supplied agent-avatar-pack-v2.
export function svg(tag, attrs, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for(const [key,value] of Object.entries(attrs))node.setAttribute(key, value);
  for(const child of children)if(child && child !== true)node.append(child);
  return node;
}



export const ArchetypeBackLayer = ({ archetype, level, palette, metalColor }) => {
  const isSteward = archetype === "00-C-butler" || level === "MAX";
  const lvNum = typeof level === "number" ? level : 4;

  if (isSteward) {
    return (
      svg("g", {},
    svg("circle", {"cx": "50", "cy": "46", "r": lvNum >= 3 ? 30 : 24, "fill": "none", "stroke": metalColor, "stroke-width": "5.5", "stroke-dasharray": "6.5 4.2", "opacity": lvNum === 1 ? 0.7 : 0.95}),
    (lvNum >= 2 && (
          svg("circle", {"cx": "50", "cy": "46", "r": "24", "fill": "none", "stroke": metalColor, "stroke-width": "1.6", "opacity": "0.65"})
        )))
    );
  }

  switch (archetype) {
    case "fox_tails":
      return (
        svg("g", {"fill": palette.accent, "opacity": "0.9"},
    svg("ellipse", {"cx": "22", "cy": "54", "rx": "14", "ry": "7", "transform": "rotate(-24 22 54)"}),
    svg("ellipse", {"cx": "78", "cy": "54", "rx": "14", "ry": "7", "transform": "rotate(24 78 54)"}),
    svg("ellipse", {"cx": "26", "cy": "40", "rx": "13", "ry": "6", "transform": "rotate(-48 26 40)", "opacity": "0.85"}),
    svg("ellipse", {"cx": "74", "cy": "40", "rx": "13", "ry": "6", "transform": "rotate(48 74 40)", "opacity": "0.85"}))
      );
    case "phoenix_shield":
      return (
        svg("g", {"fill": palette.accent},
    svg("path", {"d": "M 30 50 L 8 32 L 16 54 L 10 64 L 30 62 Z"}),
    svg("path", {"d": "M 70 50 L 92 32 L 84 54 L 90 64 L 70 62 Z"}))
      );
    case "morpho_wings":
      return (
        svg("g", {},
    svg("path", {"d": "M 48 48 C 16 20 6 42 22 56 C 12 68 28 80 48 64 Z", "fill": palette.accent, "opacity": "0.92"}),
    svg("path", {"d": "M 52 48 C 84 20 94 42 78 56 C 88 68 72 80 52 64 Z", "fill": palette.accent, "opacity": "0.92"}))
      );
    case "orbit_cube":
    case "singularity_monolith":
      return (
        svg("g", {"fill": "none", "stroke": palette.accent, "stroke-width": "3"},
    svg("ellipse", {"cx": "50", "cy": "52", "rx": "37", "ry": "12", "transform": "rotate(-18 50 52)"}),
    (archetype === "singularity_monolith" && (
            svg("ellipse", {"cx": "50", "cy": "52", "rx": "37", "ry": "12", "transform": "rotate(18 50 52)", "opacity": "0.7"})
          )))
      );
    case "chrono_cube":
      return (
        svg("g", {"fill": palette.accent},
    svg("rect", {"x": "13", "y": "16", "width": "9", "height": "9", "rx": "2.5"}),
    svg("rect", {"x": "78", "y": "16", "width": "9", "height": "9", "rx": "2.5"}),
    svg("rect", {"x": "13", "y": "72", "width": "9", "height": "9", "rx": "2.5"}),
    svg("rect", {"x": "78", "y": "72", "width": "9", "height": "9", "rx": "2.5"}))
      );
    case "abyss_tentacles":
      return (
        svg("g", {"stroke": palette.shade, "stroke-width": "6", "stroke-linecap": "round", "fill": "none"},
    svg("path", {"d": "M 32 72 Q 22 82 18 76"}),
    svg("path", {"d": "M 42 75 Q 38 86 33 84"}),
    svg("path", {"d": "M 58 75 Q 62 86 67 84"}),
    svg("path", {"d": "M 68 72 Q 78 82 82 76"}))
      );
    default:
      if (lvNum >= 3) {
        return svg("circle", {"cx": "50", "cy": "52", "r": "30", "fill": palette.glow, "opacity": "0.14"});
      }
      return null;
  }
};

export const ArchetypeBodyLayer = ({ archetype, level, palette, metalColor, outfit, dressed }) => {
  const isSteward = archetype === "00-C-butler" || level === "MAX";
  const lvNum = typeof level === "number" ? level : 4;

  const feet =
    archetype === "abyss_tentacles" ? null : (
      svg("g", {"fill": palette.shade},
    svg("rect", {"x": "36", "y": "76", "width": "8.5", "height": "10", "rx": "4.2"}),
    svg("rect", {"x": "55.5", "y": "76", "width": "8.5", "height": "10", "rx": "4.2"}))
    );

  if (isSteward) {
    return (
      svg("g", {},
    (feet),
    svg("rect", {"x": "25", "y": "18", "width": "50", "height": "63", "rx": "25", "fill": palette.primary}),
    svg("path", {"d": "M 50 18 C 64 18 75 29 75 43 L 75 56 C 75 70 64 81 50 81 Z", "fill": palette.shade, "opacity": "0.22"}),
    (dressed && lvNum >= 2 && (
          svg("g", {},
    svg("polygon", {"class": "avatar-vest", "points": "31,55 50,74 69,55 62,79 38,79", "fill": outfit.shirt}),
    svg("polygon", {"class": "avatar-bowtie", "points": "41,57 50,61.5 41,66", "fill": outfit.tie}),
    svg("polygon", {"class": "avatar-bowtie", "points": "59,57 50,61.5 59,66", "fill": outfit.tie}),
    svg("circle", {"cx": "50", "cy": "61.5", "r": "2.8", "fill": metalColor}))
        )),
    (lvNum >= 3 && (
          svg("path", {"d": "M 40 52.5 Q 45 49.5 50 52 Q 55 49.5 60 52.5", "fill": "none", "stroke": "#111827", "stroke-width": "2.5", "stroke-linecap": "round"})
        )))
    );
  }

  let shape = svg("rect", {"x": "25", "y": "20", "width": "50", "height": "60", "rx": "24", "fill": palette.primary});
  let belly = svg("ellipse", {"cx": "50", "cy": "68", "rx": "14", "ry": "8.5", "fill": palette.belly, "opacity": "0.85"});

  switch (archetype) {
    case "squircle_cube":
    case "visor_bot":
    case "monocle_square":
    case "orbit_cube":
    case "chrono_cube":
      shape = svg("rect", {"x": "24", "y": "22", "width": "52", "height": "56", "rx": "15", "fill": palette.primary});
      break;
    case "brick_aqua":
    case "folio_book":
      shape = svg("rect", {"x": "28", "y": "18", "width": "44", "height": "62", "rx": "10", "fill": palette.primary});
      break;
    case "teardrop_prism":
      shape = svg("path", {"d": "M 50 16 C 68 36 74 52 72 64 C 70 76 61 81 50 81 C 39 81 30 76 28 64 C 26 52 32 36 50 16 Z", "fill": palette.primary});
      break;
    case "puff_ears":
    case "cat_headphones":
    case "morpho_wings":
      shape = svg("circle", {"cx": "50", "cy": "51", "r": "27", "fill": palette.primary});
      break;
    case "cone_antenna":
    case "twin_antenna":
      shape = svg("path", {"d": "M 50 20 L 76 72 Q 78 79 70 79 L 30 79 Q 22 79 24 72 Z", "fill": palette.primary});
      belly = svg("ellipse", {"cx": "50", "cy": "70", "rx": "15", "ry": "6", "fill": palette.belly, "opacity": "0.8"});
      break;
    case "pebble_oval":
    case "yinyang_pod":
      shape = svg("rect", {"x": "20", "y": "30", "width": "60", "height": "44", "rx": "22", "fill": palette.primary});
      belly =
        archetype === "yinyang_pod" ? (
          svg("path", {"d": "M 50 30 L 58 30 A 22 22 0 0 1 58 74 L 50 74 Z", "fill": palette.belly})
        ) : null;
      break;
    case "arch_tangerine":
      shape = svg("path", {"d": "M 22 74 A 28 36 0 0 1 78 74 Z", "fill": palette.primary});
      belly = null;
      break;
    case "cloud_cap":
      shape = (
        svg("g", {"fill": palette.primary},
    svg("circle", {"cx": "36", "cy": "58", "r": "16"}),
    svg("circle", {"cx": "64", "cy": "58", "r": "16"}),
    svg("circle", {"cx": "50", "cy": "46", "r": "19"}),
    svg("rect", {"x": "28", "y": "56", "width": "44", "height": "20", "rx": "10"}))
      );
      belly = svg("rect", {"x": "30", "y": "64", "width": "40", "height": "12", "rx": "6", "fill": palette.shade, "opacity": "0.35"});
      break;
    case "forge_hex":
    case "beret_blob":
      shape = svg("polygon", {"points": "50,18 76,33 76,65 50,80 24,65 24,33", "fill": palette.primary});
      break;
    case "crown_trapezoid":
      shape = svg("path", {"d": "M 30 24 L 70 24 Q 76 24 77 32 L 79 70 Q 79 78 70 78 L 30 78 Q 21 78 21 70 L 23 32 Q 24 24 30 24 Z", "fill": palette.primary});
      break;
    case "pincer_diamond":
    case "sovereign_crown":
      shape = svg("polygon", {"points": "50,18 80,50 50,82 20,50", "fill": palette.primary});
      belly = svg("polygon", {"points": "50,54 64,66 50,78 36,66", "fill": palette.accent, "opacity": "0.85"});
      break;
    case "hourglass_core":
      shape = svg("path", {"d": "M 28 22 L 72 22 L 57 50 L 72 78 L 28 78 L 43 50 Z", "fill": palette.primary});
      belly = svg("polygon", {"points": "44,74 56,74 50,60", "fill": palette.accent});
      break;
    case "bastion_shield":
    case "phoenix_shield":
    case "singularity_monolith":
      shape = svg("path", {"d": "M 26 24 L 50 18 L 74 24 L 72 58 Q 68 74 50 82 Q 32 74 28 58 Z", "fill": palette.primary});
      belly = svg("path", {"d": "M 34 32 L 50 27 L 66 32 L 64 56 Q 60 66 50 72 Q 40 66 36 56 Z", "fill": palette.belly, "opacity": "0.28"});
      break;
    case "owl_crest":
    case "fox_tails":
    case "qilin_antlers":
      shape = svg("rect", {"x": "26", "y": "24", "width": "48", "height": "54", "rx": "22", "fill": palette.primary});
      break;
    case "abyss_tentacles":
      shape = svg("path", {"d": "M 24 56 A 26 28 0 0 1 76 56 L 76 68 Q 76 74 68 74 L 32 74 Q 24 74 24 68 Z", "fill": palette.primary});
      belly = null;
      break;
  }

  return (
    svg("g", {},
    (feet),
    (shape),
    (belly))
  );
};

export const ArchetypeAccessoryLayer = ({ archetype, level, palette, metalColor, outfit, dressed }) => {
  const isSteward = archetype === "00-C-butler" || level === "MAX";
  const lvNum = typeof level === "number" ? level : 4;

  if (isSteward) {
    return (
      svg("g", {},
    (lvNum === 1 ? (
          svg("g", {},
    svg("ellipse", {"cx": "50", "cy": "20", "rx": "13", "ry": "3.2", "fill": palette.shade}),
    svg("path", {"d": "M 41 20 A 9 7 0 0 1 59 20 Z", "fill": palette.primary}),
    svg("rect", {"x": "41", "y": "17.5", "width": "18", "height": "2", "fill": metalColor}))
        ) : (
          svg("g", {"transform": "rotate(7 50 18)"},
    svg("rect", {"x": "33", "y": "17", "width": "34", "height": "4.5", "rx": "2.2", "fill": palette.shade}),
    svg("rect", {"x": "39", "y": "3", "width": "22", "height": "15", "rx": "3", "fill": palette.primary}),
    svg("rect", {"x": "39", "y": "13.5", "width": "22", "height": "3.2", "fill": metalColor}))
        )))
    );
  }

  switch (archetype) {
    case "capsule_sprout":
      return (
        svg("g", {"stroke": "#22C55E", "stroke-width": "2.5", "fill": "#4ADE80", "stroke-linecap": "round"},
    svg("line", {"x1": "50", "y1": "20", "x2": "50", "y2": "11"}),
    svg("ellipse", {"cx": "44", "cy": "11", "rx": "5.5", "ry": "3", "transform": "rotate(-24 44 11)"}),
    svg("ellipse", {"cx": "56", "cy": "11", "rx": "5.5", "ry": "3", "transform": "rotate(24 56 11)"}))
      );
    case "puff_ears":
      return (
        svg("g", {"fill": palette.primary},
    svg("circle", {"cx": "31", "cy": "27", "r": "7.5"}),
    svg("circle", {"cx": "69", "cy": "27", "r": "7.5"}),
    svg("circle", {"cx": "31", "cy": "27", "r": "3.5", "fill": palette.belly}),
    svg("circle", {"cx": "69", "cy": "27", "r": "3.5", "fill": palette.belly}))
      );
    case "cone_antenna":
      return (
        svg("g", {},
    svg("line", {"x1": "50", "y1": "20", "x2": "50", "y2": "10", "stroke": palette.shade, "stroke-width": "2.6", "stroke-linecap": "round"}),
    svg("circle", {"cx": "50", "cy": "9", "r": "4", "fill": palette.accent}))
      );
    case "cat_headphones":
      return (
        svg("g", {},
    svg("path", {"d": "M 24 48 A 26 26 0 0 1 76 48", "fill": "none", "stroke": "#1E293B", "stroke-width": "4.5", "stroke-linecap": "round"}),
    svg("rect", {"x": "19", "y": "42", "width": "7", "height": "14", "rx": "3.5", "fill": "#334155"}),
    svg("rect", {"x": "74", "y": "42", "width": "7", "height": "14", "rx": "3.5", "fill": "#334155"}))
      );
    case "visor_bot":
      return (
        svg("rect", {"x": "28", "y": "37", "width": "44", "height": "16", "rx": "6", "fill": "#38BDF8", "fill-opacity": "0.32", "stroke": "#7DD3FC", "stroke-width": "2.2"})
      );
    case "twin_antenna":
      return (
        svg("g", {"stroke": palette.accent, "stroke-width": "2.4", "stroke-linecap": "round"},
    svg("line", {"x1": "46", "y1": "22", "x2": "38", "y2": "10"}),
    svg("line", {"x1": "54", "y1": "22", "x2": "62", "y2": "10"}),
    svg("circle", {"cx": "38", "cy": "10", "r": "3", "fill": palette.accent}),
    svg("circle", {"cx": "62", "cy": "10", "r": "3", "fill": palette.accent}))
      );
    case "monocle_square":
      return (
        svg("g", {},
    svg("circle", {"cx": "60", "cy": "45", "r": "8.5", "fill": "none", "stroke": metalColor, "stroke-width": "2.2"}),
    dressed && svg("polygon", {"points": "43,66 50,70 43,74", "fill": outfit.tie}),
    dressed && svg("polygon", {"points": "57,66 50,70 57,74", "fill": outfit.tie}))
      );
    case "cloud_cap":
      return (
        svg("g", {},
    svg("path", {"d": "M 38 28 Q 52 10 68 24 L 62 30 Q 50 26 38 28 Z", "fill": "#4F46E5"}),
    svg("circle", {"cx": "69", "cy": "24", "r": "3.5", "fill": "#E0E7FF"}))
      );
    case "forge_hex":
      return svg("rect", {"x": "26", "y": "29", "width": "48", "height": "7", "rx": "3.5", "fill": "#1E293B"});
    case "folio_book":
      return svg("polygon", {"points": "36,18 44,18 44,34 40,30 36,34", "fill": "#F97316"});
    case "beret_blob":
      return svg("ellipse", {"cx": "54", "cy": "20", "rx": "18", "ry": "6", "transform": "rotate(10 54 20)", "fill": "#1E293B"});
    case "crown_trapezoid":
    case "sovereign_crown":
      return (
        svg("polygon", {"points": "36,16 40,6 46,12 50,4 54,12 60,6 64,16", "fill": metalColor})
      );
    case "halo_capsule":
      return svg("ellipse", {"cx": "50", "cy": "11", "rx": "14", "ry": "4", "fill": "none", "stroke": "#FDE68A", "stroke-width": "2.8"});
    case "owl_crest":
      return (
        svg("g", {"fill": metalColor},
    svg("polygon", {"points": "30,22 44,32 34,34"}),
    svg("polygon", {"points": "70,22 56,32 66,34"}))
      );
    case "bastion_shield":
      return svg("polygon", {"points": "50,6 55,24 45,24", "fill": "#38BDF8"});
    case "qilin_antlers":
      return (
        svg("g", {"stroke": "#6EE7B7", "stroke-width": "2.8", "stroke-linecap": "round", "fill": "none"},
    svg("path", {"d": "M 38 24 L 32 10 M 34 16 L 26 14"}),
    svg("path", {"d": "M 62 24 L 68 10 M 66 16 L 74 14"}))
      );
    case "phoenix_shield":
      return svg("polygon", {"points": "50,24 54,30 50,36 46,30", "fill": "#FEF08A"});
    default:
      return null;
  }
};

export function renderEyes({isCyclops, visualExpr, isAlarm, isSteward, lvNum, activeMetal}) {
    if (visualExpr === "sleepy") {
      return svg("g", {"stroke": "#E2E8F0", "stroke-width": "2.5", "stroke-linecap": "round", fill: "none"},
        isCyclops
          ? svg("path", {d: "M 42 46 Q 50 51 58 46"})
          : svg("g", {},svg("path", {d: "M 35 46 Q 40 49.5 45 46"}),svg("path", {d: "M 55 46 Q 60 49.5 65 46"})),
        isSteward && lvNum >= 3 && svg("circle", {cx:60,cy:45,r:8.6,stroke:activeMetal,"stroke-width":2}));
    }
    if (isCyclops) {
      return (
        svg("g", {},
    svg("circle", {"cx": "50", "cy": "46", "r": "10", "fill": "#0F172A", "stroke": activeMetal, "stroke-width": "2.2"}),
    svg("circle", {"cx": "50", "cy": "46", "r": "5", "fill": isAlarm ? "#EF4444" : "#F87171"}),
    svg("circle", {"cx": "52", "cy": "44", "r": "1.8", "fill": "#FFFFFF"}))
      );
    }

    if (visualExpr === "cheerful") {
      return (
        svg("g", {"stroke": "#FFFFFF", "stroke-width": "2.8", "stroke-linecap": "round", "fill": "none"},
    svg("path", {"d": "M 34 48 Q 40 40 46 48"}),
    svg("path", {"d": "M 54 48 Q 60 40 66 48"}))
      );
    }

    if (visualExpr === "alert") {
      return (
        svg("g", {},
    svg("circle", {"cx": "40", "cy": "45", "r": "6", "fill": "#FFFFFF"}),
    svg("circle", {"cx": "60", "cy": "45", "r": "6", "fill": "#FFFFFF"}),
    svg("circle", {"cx": "40", "cy": "45", "r": "2.6", "fill": "#DC2626"}),
    svg("circle", {"cx": "60", "cy": "45", "r": "2.6", "fill": "#DC2626"}),
    svg("path", {"d": "M 33 37 L 46 41", "stroke": "#EF4444", "stroke-width": "2.6", "stroke-linecap": "round"}),
    svg("path", {"d": "M 67 37 L 54 41", "stroke": "#EF4444", "stroke-width": "2.6", "stroke-linecap": "round"}))
      );
    }

    return (
      svg("g", {},
    svg("ellipse", {"cx": "40", "cy": "45", "rx": "5.5", "ry": "6.2", "fill": "#FFFFFF"}),
    svg("ellipse", {"cx": "60", "cy": "45", "rx": "5.5", "ry": "6.2", "fill": "#FFFFFF"}),
    svg("circle", {"cx": "40", "cy": "45", "r": "2.8", "fill": "#0F172A"}),
    svg("circle", {"cx": "60", "cy": "45", "r": "2.8", "fill": "#0F172A"}),
    svg("circle", {"cx": "41.5", "cy": "43.5", "r": "1.1", "fill": "#FFFFFF"}),
    svg("circle", {"cx": "61.5", "cy": "43.5", "r": "1.1", "fill": "#FFFFFF"}),
    (isSteward && lvNum >= 3 && (
          svg("g", {},
    svg("circle", {"cx": "60", "cy": "45", "r": "8.6", "fill": "none", "stroke": activeMetal, "stroke-width": "2"}),
    svg("path", {"d": "M 68.5 45 Q 72 56 68 65", "fill": "none", "stroke": activeMetal, "stroke-width": "1.4", "stroke-dasharray": "2 1.5"}))
        )),
    (visualExpr === "curious" && svg("path",{d:"M 33 37 Q 39 32 45 36",stroke:activeMetal,"stroke-width":2.2,fill:"none","stroke-linecap":"round"})),
    (visualExpr === "sharp" && (
          svg("g", {"stroke": activeMetal, "stroke-width": "2.2", "stroke-linecap": "round"},
    svg("line", {"x1": "33", "y1": "38", "x2": "46", "y2": "41"}),
    svg("line", {"x1": "67", "y1": "38", "x2": "54", "y2": "41"}))
        )))
    );
}
