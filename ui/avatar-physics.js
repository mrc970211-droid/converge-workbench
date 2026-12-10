export function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
}
export function lerp(current, target, alpha) {
    return current + (target - current) * clamp(alpha, 0, 1);
}
function hexToHsl(hex) {
    const clean = hex.replace("#", "");
    const full = clean.length === 3 ? clean.split("").map((c)=>c + c).join("") : clean.padEnd(6, "0").slice(0, 6);
    const r = parseInt(full.slice(0, 2), 16) / 255;
    const g = parseInt(full.slice(2, 4), 16) / 255;
    const b = parseInt(full.slice(4, 6), 16) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    let h = 0;
    let s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        switch(max){
            case r:
                h = (g - b) / d + (g < b ? 6 : 0);
                break;
            case g:
                h = (b - r) / d + 2;
                break;
            case b:
                h = (r - g) / d + 4;
                break;
        }
        h /= 6;
    }
    return {
        h: Math.round(h * 360),
        s: Math.round(s * 100),
        l: Math.round(l * 100)
    };
}
function hslToHex(h, s, l) {
    const hue = (h % 360 + 360) % 360;
    const sat = clamp(s, 0, 100) / 100;
    const light = clamp(l, 0, 100) / 100;
    const c = (1 - Math.abs(2 * light - 1)) * sat;
    const x = c * (1 - Math.abs(hue / 60 % 2 - 1));
    const m = light - c / 2;
    let r1 = 0, g1 = 0, b1 = 0;
    if (hue < 60) {
        r1 = c;
        g1 = x;
    } else if (hue < 120) {
        r1 = x;
        g1 = c;
    } else if (hue < 180) {
        g1 = c;
        b1 = x;
    } else if (hue < 240) {
        g1 = x;
        b1 = c;
    } else if (hue < 300) {
        r1 = x;
        b1 = c;
    } else {
        r1 = c;
        b1 = x;
    }
    const toHex = (v)=>Math.round((v + m) * 255).toString(16).padStart(2, "0");
    return `#${toHex(r1)}${toHex(g1)}${toHex(b1)}`.toUpperCase();
}
export function derivePalette(primaryHex, customSecondary) {
    const base = hexToHsl(primaryHex);
    const sec = customSecondary ? hexToHsl(customSecondary) : {
        h: (base.h + 32) % 360,
        s: base.s,
        l: base.l
    };
    return {
        primary: hslToHex(base.h, base.s, base.l),
        shade: hslToHex(base.h, clamp(base.s + 6, 0, 100), clamp(base.l - 18, 10, 90)),
        belly: hslToHex(base.h, clamp(base.s - 10, 0, 100), clamp(base.l + 24, 25, 95)),
        accent: hslToHex(sec.h, clamp(sec.s + 10, 0, 100), clamp(sec.l + 8, 30, 88)),
        metal: customSecondary || "#D69E2E",
        glow: hslToHex(base.h, clamp(base.s + 15, 0, 100), clamp(base.l + 16, 40, 85))
    };
}
const TEMPERAMENTS = {
    steady: {
        breathPeriodSec: 4.5,
        lookRadiusPx: 320,
        stiffness: 145,
        damping: 18,
        blinkIntervalMin: 4.0,
        blinkIntervalMax: 7.5
    },
    agile: {
        breathPeriodSec: 3.1,
        lookRadiusPx: 420,
        stiffness: 240,
        damping: 15,
        blinkIntervalMin: 2.2,
        blinkIntervalMax: 5.0
    },
    plush: {
        breathPeriodSec: 3.8,
        lookRadiusPx: 340,
        stiffness: 165,
        damping: 12,
        blinkIntervalMin: 2.8,
        blinkIntervalMax: 6.0
    },
    stoic: {
        breathPeriodSec: 5.2,
        lookRadiusPx: 220,
        stiffness: 120,
        damping: 22,
        blinkIntervalMin: 5.5,
        blinkIntervalMax: 9.5
    }
};
export function createInitialRuntimeState(phaseOffset = 0) {
    return {
        scaleX: 1,
        scaleY: 1,
        tx: 0,
        ty: 0,
        rot: 0,
        eyeX: 0,
        eyeY: 0,
        accX: 0,
        accY: 0,
        accRot: 0,
        gearAngle: phaseOffset * 180 / Math.PI,
        subGearAngle: 0,
        hoverBoost: 0,
        pressPulse: 0,
        scarePulse: 0,
        wakePulse: 0,
        dragTiltDeg: 0,
        clickCombo: 0,
        lastClickTs: 0,
        angryTimer: 0,
        blinkTimer: 0,
        nextBlinkAt: 2.0 + phaseOffset % 3.5
    };
}
export function triggerPointerClick(rt, nowSec) {
    rt.pressPulse = 1.0;
    if (nowSec - rt.lastClickTs < 1.2) {
        rt.clickCombo += 1;
    } else {
        rt.clickCombo = 1;
    }
    rt.lastClickTs = nowSec;
    if (rt.clickCombo >= 10) {
        rt.angryTimer = 2.0;
        rt.clickCombo = 0;
    }
}
export function triggerPointerScare(rt) {
    rt.scarePulse = Math.max(rt.scarePulse, 0.85);
}
export function triggerWakeBounce(rt) {
    rt.wakePulse = 1.0;
}
export function stateExpression(state, fallback) {
    switch(state){
        case "thinking":
        case "orchestrating":
            return "curious";
        case "working":
        case "dispatching":
            return "sharp";
        case "done":
            return "cheerful";
        case "waiting":
            return "surprised";
        case "standby":
            return "calm";
        case "error":
        case "halt":
            return "alert";
        case "sleeping":
            return "sleepy";
        default:
            return fallback;
    }
}
export function stepAvatarPhysics(dna, rt, rect, pointer, isHovered, dt, elapsedSec, localHour) {
    const safeDt = clamp(dt, 0.001, 0.05);
    const cfg = TEMPERAMENTS[dna.temperament] || TEMPERAMENTS.steady;
    const isSteward = dna.level === "MAX" || dna.archetype === "00-C-butler";
    const isSleeping = dna.state === "sleeping";
    const isAlarmRed = dna.state === "halt" || dna.state === "error";
    rt.hoverBoost = lerp(rt.hoverBoost, isHovered && !isSleeping ? 1 : 0, safeDt * 12);
    rt.pressPulse = Math.max(0, rt.pressPulse - safeDt * 2.8);
    rt.scarePulse = Math.max(0, rt.scarePulse - safeDt * 2.4);
    rt.wakePulse = Math.max(0, rt.wakePulse - safeDt * 2.2);
    rt.angryTimer = Math.max(0, rt.angryTimer - safeDt);
    rt.dragTiltDeg = lerp(rt.dragTiltDeg, 0, safeDt * 8);
    rt.blinkTimer += safeDt;
    let blinkFactor = 0;
    if (!isSleeping && dna.state !== "done" && rt.blinkTimer >= rt.nextBlinkAt) {
        const progress = (rt.blinkTimer - rt.nextBlinkAt) / 0.16;
        if (progress <= 1) {
            blinkFactor = Math.sin(progress * Math.PI);
        } else {
            rt.blinkTimer = 0;
            const span = cfg.blinkIntervalMax - cfg.blinkIntervalMin;
            const jitter = (Math.sin(elapsedSec * 1.7 + dna.phaseOffset) + 1) * 0.5 * span;
            rt.nextBlinkAt = cfg.blinkIntervalMin + jitter;
        }
    }
    if (isSleeping) blinkFactor = 1;
    let rawDx = 0;
    let rawDy = 0;
    if (!isSleeping && rect && rect.width > 0) {
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const dx = pointer.x - cx;
        const dy = pointer.y - cy;
        const dist = Math.hypot(dx, dy);
        if (dist < cfg.lookRadiusPx) {
            const weight = 1 - dist / cfg.lookRadiusPx;
            const norm = dist > 0.001 ? dist : 1;
            rawDx = dx / norm * weight;
            rawDy = dy / norm * weight;
            if (pointer.speed > 1800 && dist < 130) {
                triggerPointerScare(rt);
            }
        } else if (elapsedSec - pointer.lastMoveTs > 5.0) {
            rawDx = Math.sin(elapsedSec * 0.7 + dna.phaseOffset) * 0.25;
            rawDy = Math.cos(elapsedSec * 0.5 + dna.phaseOffset) * 0.18;
        }
    }
    const deepSleep = isSleeping && (localHour >= 22 || localHour < 7);
    const period = cfg.breathPeriodSec * (deepSleep ? 1.55 : isSleeping ? 1.2 : 1);
    const phase = elapsedSec * (Math.PI * 2 / period) + dna.phaseOffset;
    const breathWave = Math.sin(phase);
    let targetScaleX = 1 - breathWave * 0.018;
    let targetScaleY = 1 + breathWave * 0.025;
    let targetTx = rawDx * 2.2;
    let targetTy = rawDy * 1.8 - rt.hoverBoost * 3.2;
    let targetRot = clamp(rawDx * 4.2 + rt.dragTiltDeg, -18, 18);
    let targetEyeX = clamp(rawDx * 4.6, -4.6, 4.6);
    let targetEyeY = clamp(rawDy * 4.0, -4.0, 4.0);
    if (dna.state === "thinking" || dna.state === "orchestrating") {
        targetEyeX = targetEyeX * 0.75 + Math.sin(elapsedSec * 2.2 + dna.phaseOffset) * 2.4;
        targetEyeY = -2.8 + Math.cos(elapsedSec * 1.6) * 0.8;
        targetRot += Math.sin(elapsedSec * 2.0 + dna.phaseOffset) * 2.2;
    } else if (dna.state === "working" || dna.state === "dispatching") {
        const hop = Math.abs(Math.sin(elapsedSec * 11 + dna.phaseOffset));
        targetTy -= hop * 3.5;
        targetScaleY += hop * 0.045;
        targetScaleX -= hop * 0.032;
        targetEyeX = targetEyeX * 0.75 + Math.sin(elapsedSec * 14 + dna.phaseOffset) * 3.6;
    } else if (dna.state === "done") {
        const bounce = Math.abs(Math.sin(elapsedSec * 6.5));
        targetTy -= bounce * 5.2;
    } else if (dna.state === "waiting") {
        targetTx += Math.sin(elapsedSec * 5.0) * 2.5;
        targetRot += Math.cos(elapsedSec * 5.0) * 3.0;
    } else if (isAlarmRed) {
        targetTx += Math.sin(elapsedSec * 42) * 3.4;
        targetRot += Math.cos(elapsedSec * 36) * 2.6;
    } else if (isSleeping) {
        targetScaleX = 1.035 - breathWave * 0.022;
        targetScaleY = (deepSleep ? 0.91 : 0.96) + breathWave * 0.035;
        targetTy = (deepSleep ? 4 : 1.5) - breathWave * 1.2;
        targetRot = Math.sin(dna.phaseOffset) * (deepSleep ? 6 : 3);
        targetEyeX = 0;
        targetEyeY = 0;
    }
    const isThinking = dna.state === "thinking";
    const isWorking = dna.state === "working";
    const gesture = elapsedSec * 3.3 + dna.phaseOffset;
    if (isThinking || isWorking) {
        switch (dna.archetype) {
            case "00-C-butler":
                targetRot += Math.sin(gesture) * 3;
                break;
            case "monocle_square":
                targetRot -= 5;
                targetEyeY -= 1.2;
                break;
            case "puff_ears":
                targetTy -= Math.abs(Math.sin(gesture * 1.6)) * 3.8;
                targetRot += Math.sin(gesture) * 4;
                break;
        }
    }
    if (rt.pressPulse > 0) {
        const p = Math.sin(rt.pressPulse * Math.PI);
        targetScaleX += p * 0.14;
        targetScaleY -= p * 0.16;
        targetTy += p * 2.0;
    }
    if (rt.wakePulse > 0) {
        const w = Math.sin(rt.wakePulse * Math.PI);
        targetTy -= w * 6.5;
        targetScaleY += w * 0.1;
        targetScaleX -= w * 0.07;
    }
    if (rt.scarePulse > 0) {
        const s = Math.sin(rt.scarePulse * Math.PI);
        targetTx += clamp(pointer.vx * 0.004, -5, 5) * s;
        targetRot += clamp(pointer.vx * 0.006, -9, 9) * s;
    }
    const followAlpha = clamp(cfg.stiffness / 1000 * (60 * safeDt), 0.04, 0.35);
    rt.scaleX = lerp(rt.scaleX, targetScaleX, followAlpha);
    rt.scaleY = lerp(rt.scaleY, targetScaleY, followAlpha);
    rt.tx = lerp(rt.tx, targetTx, followAlpha);
    rt.ty = lerp(rt.ty, targetTy, followAlpha);
    rt.rot = lerp(rt.rot, targetRot, followAlpha);
    rt.eyeX = lerp(rt.eyeX, targetEyeX, clamp(followAlpha * 1.35, 0.06, 0.45));
    rt.eyeY = lerp(rt.eyeY, targetEyeY, clamp(followAlpha * 1.35, 0.06, 0.45));
    const accAlpha = clamp(cfg.stiffness / (cfg.damping * 80) * (60 * safeDt), 0.03, 0.25);
    let hatHop = rt.hoverBoost * -3.5 + Math.sin(rt.pressPulse * Math.PI) * -5.5 + Math.sin(rt.wakePulse * Math.PI) * -4.0;
    if (isThinking && dna.archetype === "monocle_square") hatHop -= Math.max(0, Math.sin(gesture)) * 3;
    rt.accX = lerp(rt.accX, -rt.tx * 0.45, accAlpha);
    rt.accY = lerp(rt.accY, hatHop - breathWave * 1.2, accAlpha);
    rt.accRot = lerp(rt.accRot, -rt.rot * 0.75 + Math.sin(rt.pressPulse * Math.PI * 2) * 4.5, accAlpha);
    const load = clamp(dna.loadFactor ?? (dna.state === "working" || dna.state === "orchestrating" ? 0.85 : 0.2), 0, 1);
    const gearSpeedDegPerSec = isSleeping || isAlarmRed ? 0 : 6 + load * 42;
    rt.gearAngle = (rt.gearAngle + gearSpeedDegPerSec * safeDt) % 360;
    if (!isSleeping) rt.subGearAngle = (rt.subGearAngle - (12 + load * 48) * safeDt) % 360;
    let effectiveExpression = stateExpression(dna.state, dna.expression);
    if (rt.angryTimer > 0) effectiveExpression = "alert";
    else if (rt.scarePulse > 0.35) effectiveExpression = "surprised";
    return {
        rootScaleX: rt.scaleX,
        rootScaleY: rt.scaleY,
        rootTranslateX: rt.tx,
        rootTranslateY: rt.ty,
        rootRotateDeg: rt.rot,
        shadowOffsetX: clamp(-rt.tx * 0.25, -2, 2),
        shadowOffsetY: clamp(2 - rt.ty * 0.2, 1, 4),
        backLayerX: clamp(-rawDx * 2.6, -2.6, 2.6),
        backLayerY: clamp(-rawDy * 2.2, -2.2, 2.2),
        backLayerRotateDeg: isSteward ? rt.gearAngle : clamp(-rawDx * 3, -3, 3),
        bodyLayerX: clamp(rawDx * 1.8, -1.8, 1.8),
        bodyLayerY: clamp(rawDy * 1.4, -1.4, 1.4),
        bodyLayerRotateDeg: clamp(rawDx * 2.5, -2.5, 2.5),
        accessoryLayerX: rt.accX,
        accessoryLayerY: rt.accY,
        accessoryLayerRotateDeg: rt.accRot,
        eyeLayerX: rt.eyeX,
        eyeLayerY: rt.eyeY,
        handLeftX: clamp(rawDx * 2.5 - rt.hoverBoost * 1.5, -4, 4),
        handLeftY: dna.state === "waiting" ? -3.5 + Math.sin(elapsedSec * 8) * 2.5 : dna.state === "orchestrating" ? -2.5 + Math.sin(elapsedSec * 7) * 2.5 : clamp(rawDy * 2.0 + breathWave * 1.5, -4, 4),
        handRightX: dna.state === "dispatching" ? 4.5 : clamp(rawDx * 2.5 + rt.hoverBoost * 1.5, -4, 4),
        handRightY: dna.state === "dispatching" ? -3.5 : dna.state === "orchestrating" ? -2.5 + Math.cos(elapsedSec * 7) * 2.5 : clamp(rawDy * 2.0 - breathWave * 1.5, -4, 4),
        gearAngleDeg: rt.gearAngle,
        secondaryGearAngleDeg: rt.subGearAngle,
        blinkFactor,
        effectiveExpression,
        isAlarmRed,
        blushOpacity: dna.expression === "cheerful" || rt.hoverBoost > 0.7 ? 0.55 : 0.15,
        sleepPhase: phase
    };
}
