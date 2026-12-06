import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { registerServiceWorker } from "../src/scripts/sw-register.ts";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const MANIFEST_PATH = path.join(ROOT_DIR, "public", "manifest.json");
const SW_PATH = path.join(ROOT_DIR, "public", "sw.js");
const ICONS_DIR = path.join(ROOT_DIR, "public", "icons");
const LAYOUT_PATH = path.join(ROOT_DIR, "src", "layouts", "Layout.astro");

describe("Pages static security and cache policies", () => {
  const text = fs.readFileSync(path.join(ROOT_DIR, "public", "_headers"), "utf-8");
  const rules = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;

  for (const line of text.split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    assert.ok(line.length <= 2000, "Pages header lines must fit its 2000-character limit");
    if (!/^\s/.test(line)) {
      assert.ok(line.startsWith("/"), "header rules must use absolute paths");
      assert.ok(!rules.has(line), `duplicate header rule: ${line}`);
      current = new Map();
      rules.set(line, current);
    } else {
      const match = line.match(/^\s+([\w-]+):\s+(.+)$/);
      assert.ok(match && current, "header values must be indented beneath a path");
      const name = match[1].toLowerCase();
      assert.ok(!current.has(name), `duplicate header: ${name}`);
      current.set(name, match[2]);
    }
  }

  it("protects all static routes against framing and content-type confusion", () => {
    const global = rules.get("/*");
    assert.ok(global);
    assert.equal(global.get("x-frame-options"), "DENY");
    assert.equal(global.get("x-content-type-options"), "nosniff");
    assert.equal(global.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.equal(global.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
  });

  it("limits active resources to this origin while preserving standard Alpine evaluation", () => {
    const policy = rules.get("/*")?.get("content-security-policy");
    assert.ok(policy);
    const directives = new Map(
      policy.split(";").map((part) => {
        const [name, ...sources] = part.trim().split(/\s+/);
        return [name, sources];
      }),
    );
    for (const directive of [
      "default-src",
      "connect-src",
      "font-src",
      "worker-src",
      "base-uri",
      "form-action",
    ]) {
      assert.deepEqual(directives.get(directive), ["'self'"], directive);
    }
    assert.deepEqual(directives.get("script-src"), ["'self'", "'unsafe-eval'"]);
    assert.deepEqual(directives.get("style-src"), ["'self'", "'unsafe-inline'"]);
    assert.deepEqual(directives.get("img-src"), ["'self'", "data:"]);
    assert.deepEqual(directives.get("object-src"), ["'none'"]);
    assert.deepEqual(directives.get("frame-ancestors"), ["'none'"]);
  });

  it("requires service worker and manifest HTTP cache revalidation", () => {
    for (const asset of ["/sw.js", "/manifest.json"]) {
      assert.equal(rules.get(asset)?.get("cache-control"), "public, max-age=0, must-revalidate");
    }
  });

  it("reserves immutable caching for content-hashed Astro assets", () => {
    assert.equal(
      rules.get("/_astro/*")?.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    assert.equal(rules.get("/*")?.has("cache-control"), false);
    for (const [route, headers] of rules) {
      if (route !== "/_astro/*") assert.ok(!headers.get("cache-control")?.includes("immutable"));
    }
  });
});

describe("PWA Web App Manifest (Scenario 1)", () => {
  it("manifest.json exists and contains standalone configuration and required fields", () => {
    assert.strictEqual(fs.existsSync(MANIFEST_PATH), true, "manifest.json must exist in public/");
    const content = fs.readFileSync(MANIFEST_PATH, "utf-8");
    const manifest = JSON.parse(content) as Record<string, unknown>;

    assert.strictEqual(manifest.name, "SnapTally");
    assert.strictEqual(manifest.short_name, "SnapTally");
    assert.strictEqual(manifest.start_url, "/");
    assert.strictEqual(manifest.display, "standalone");
    assert.strictEqual(manifest.orientation, "portrait");
    assert.strictEqual(typeof manifest.theme_color, "string");
    assert.strictEqual(typeof manifest.background_color, "string");

    assert.strictEqual(Array.isArray(manifest.icons), true);
    const icons = manifest.icons as Array<{
      src: string;
      sizes: string;
      type: string;
      purpose?: string;
    }>;
    assert.ok(icons.length >= 3, "manifest must define at least 3 icon variants");

    const has192 = icons.some((i) => i.sizes === "192x192" && i.src.includes("192"));
    const has512 = icons.some((i) => i.sizes === "512x512" && i.src.includes("512"));
    const hasMaskable = icons.some((i) => i.purpose?.includes("maskable"));

    assert.strictEqual(has192, true, "manifest must define 192x192 icon");
    assert.strictEqual(has512, true, "manifest must define 512x512 icon");
    assert.strictEqual(hasMaskable, true, "manifest must define maskable icon");

    // Verify all icon paths exist
    for (const icon of icons) {
      const cleanPath = icon.src.startsWith("/") ? icon.src.slice(1) : icon.src;
      const fullPath = path.join(ROOT_DIR, "public", cleanPath);
      assert.strictEqual(
        fs.existsSync(fullPath),
        true,
        `Icon file ${icon.src} must exist at ${fullPath}`,
      );
    }
  });
});

describe("PWA App Icon Assets", () => {
  const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it("contains valid PNG and SVG icons with valid binary signatures", () => {
    const requiredIcons = [
      "icon-192.png",
      "icon-512.png",
      "icon-maskable-192.png",
      "icon-maskable-512.png",
      "apple-touch-icon.png",
      "icon.svg",
    ];

    for (const file of requiredIcons) {
      const filePath = path.join(ICONS_DIR, file);
      assert.strictEqual(fs.existsSync(filePath), true, `${file} must exist in public/icons/`);
      const stat = fs.statSync(filePath);
      assert.ok(stat.size > 0, `${file} must not be empty`);

      if (file.endsWith(".png")) {
        const buf = Buffer.alloc(8);
        const fd = fs.openSync(filePath, "r");
        fs.readSync(fd, buf, 0, 8, 0);
        fs.closeSync(fd);
        assert.deepStrictEqual(buf, PNG_HEADER, `${file} must have valid PNG magic signature`);
      }
    }
  });
});

describe("PWA Service Worker (Scenario 2)", () => {
  it("public/sw.js exists and implements cache-first static strategy with api bypass", () => {
    assert.strictEqual(fs.existsSync(SW_PATH), true, "public/sw.js must exist");
    const swContent = fs.readFileSync(SW_PATH, "utf-8");

    assert.match(swContent, /addEventListener\(["']install["']/);
    assert.match(swContent, /addEventListener\(["']activate["']/);
    assert.match(swContent, /addEventListener\(["']fetch["']/);
    assert.match(swContent, /\/api\//, "Service worker must handle /api/ bypass");
    assert.match(swContent, /["']\/index\.html["']/, "Service worker must precache /index.html");
    assert.match(
      swContent,
      /\/_astro\//,
      "Service worker must discover and precache astro bundles",
    );
    assert.match(swContent, /location\.origin/, "Service worker must enforce same-origin check");
    assert.match(swContent, /caches\s*\.\s*open/, "Service worker must open static cache");
    assert.match(swContent, /caches\s*\.\s*match/, "Service worker must check cache first");
    assert.match(
      swContent,
      /event\s*\.\s*waitUntil/,
      "Service worker must use event.waitUntil for lifecycle operations",
    );
  });

  it("registerServiceWorker runs safely in browser environment and ignores unsupported environments", async () => {
    let registrationCalled = false;
    const originalNavigator = globalThis.navigator;
    const originalWindow = globalThis.window;

    try {
      // Test when serviceWorker is not supported
      Object.defineProperty(globalThis, "navigator", {
        value: {},
        writable: true,
        configurable: true,
      });
      registerServiceWorker(); // Should not throw

      // Test when serviceWorker is supported
      Object.defineProperty(globalThis, "navigator", {
        value: {
          serviceWorker: {
            register: async (scriptUrl: string) => {
              assert.strictEqual(scriptUrl, "/sw.js");
              registrationCalled = true;
              return {} as ServiceWorkerRegistration;
            },
          },
        },
        writable: true,
        configurable: true,
      });

      const listeners: Array<() => void> = [];
      Object.defineProperty(globalThis, "window", {
        value: {
          addEventListener: (_event: string, cb: () => void) => {
            listeners.push(cb);
          },
        },
        writable: true,
        configurable: true,
      });

      registerServiceWorker();
      assert.strictEqual(listeners.length, 1);
      listeners[0]();
      assert.strictEqual(registrationCalled, true);
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        value: originalNavigator,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        writable: true,
        configurable: true,
      });
    }
  });

  it("registerServiceWorker catches registration errors and logs warning gracefully", async () => {
    const originalNavigator = globalThis.navigator;
    const originalWindow = globalThis.window;
    const originalConsoleWarn = console.warn;

    let warnCalledWith: unknown[] | null = null;
    console.warn = (...args: unknown[]) => {
      warnCalledWith = args;
    };

    try {
      const registrationError = new Error("Registration failed");
      Object.defineProperty(globalThis, "navigator", {
        value: {
          serviceWorker: {
            register: async () => {
              throw registrationError;
            },
          },
        },
        writable: true,
        configurable: true,
      });

      const listeners: Array<() => void> = [];
      Object.defineProperty(globalThis, "window", {
        value: {
          addEventListener: (_event: string, cb: () => void) => {
            listeners.push(cb);
          },
        },
        writable: true,
        configurable: true,
      });

      registerServiceWorker();
      assert.strictEqual(listeners.length, 1);
      listeners[0]();

      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.ok(warnCalledWith !== null, "console.warn should be called on registration error");
      assert.strictEqual(warnCalledWith[0], "Service worker registration failed:");
      assert.strictEqual(warnCalledWith[1], registrationError);
    } finally {
      console.warn = originalConsoleWarn;
      Object.defineProperty(globalThis, "navigator", {
        value: originalNavigator,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        writable: true,
        configurable: true,
      });
    }
  });
});

describe("PWA HTML Head and Meta Tags in Layout", () => {
  it("Layout.astro contains manifest link, apple meta tags, and viewport-fit=cover", () => {
    const layoutContent = fs.readFileSync(LAYOUT_PATH, "utf-8");

    assert.match(layoutContent, /<link[^>]+rel=["']manifest["'][^>]+href=["']\/manifest\.json["']/);
    assert.match(
      layoutContent,
      /<meta[^>]+name=["']apple-mobile-web-app-capable["'][^>]+content=["']yes["']/,
    );
    assert.match(
      layoutContent,
      /<meta[^>]+name=["']apple-mobile-web-app-status-bar-style["'][^>]+content=["']black-translucent["']/,
    );
    assert.match(
      layoutContent,
      /<meta[^>]+name=["']apple-mobile-web-app-title["'][^>]+content=["']SnapTally["']/,
    );
    assert.match(
      layoutContent,
      /<link[^>]+rel=["']apple-touch-icon["'][^>]+href=["']\/icons\/apple-touch-icon\.png["']/,
    );
    assert.match(layoutContent, /viewport-fit=cover/);
    assert.match(
      layoutContent,
      /interactive-widget=resizes-content/,
      "Layout.astro must specify interactive-widget=resizes-content",
    );
  });

  it("index.astro and global.css enforce iOS safe area insets, no horizontal overflow, and docked header/footer", () => {
    const indexPath = path.join(ROOT_DIR, "src", "pages", "index.astro");
    const cssPath = path.join(ROOT_DIR, "src", "styles", "global.css");
    const indexContent = fs.readFileSync(indexPath, "utf-8");
    const cssContent = fs.readFileSync(cssPath, "utf-8");
    const layoutContent = fs.readFileSync(LAYOUT_PATH, "utf-8");

    assert.match(cssContent, /safe-area-inset-top/, "global.css must declare safe-area-inset-top");
    assert.match(
      cssContent,
      /safe-area-inset-bottom/,
      "global.css must declare safe-area-inset-bottom",
    );
    assert.match(
      cssContent,
      /calc\(env\(safe-area-inset-top,\s*0px\)\s*\+\s*0\.75rem\)/,
      "global.css pt-safe must provide clearance below notch/Dynamic Island",
    );
    assert.match(indexContent, /pt-safe/, "index.astro must use pt-safe");
    assert.match(indexContent, /pb-safe/, "index.astro must use pb-safe");
    assert.match(
      indexContent,
      /overflow-x-hidden/,
      "index.astro must restrict horizontal overflow",
    );
    assert.match(
      indexContent,
      /<header[^>]+flex-none/,
      "header must be flex-none to avoid offscreen scroll",
    );
    assert.doesNotMatch(
      indexContent.match(/<header\b[^>]*>/)?.[0] ?? "",
      /\bflex-wrap\b/,
      "header must not use flex-wrap to avoid multi-line shift on narrow viewports",
    );
    assert.match(
      indexContent,
      /<footer[^>]+flex-none/,
      "footer must be flex-none to avoid home bar overlap",
    );
    assert.match(
      indexContent,
      /h-full\s+min-h-screen/,
      "index.astro must use h-full min-h-screen to avoid WebKit standalone dvh chin gap",
    );
    assert.match(
      cssContent,
      /height:\s*100%/,
      "global.css must declare height: 100% on html, body",
    );
    assert.match(
      layoutContent,
      /<html[^>]+class="[^"]*h-full/,
      "Layout.astro must declare h-full on html",
    );
    assert.match(
      layoutContent,
      /<body[^>]+class="[^"]*h-full/,
      "Layout.astro must declare h-full on body",
    );
    assert.match(
      indexContent,
      /min-h-\[44px\]\s+min-w-\[44px\][^>]*@click="openOutboxDrawer\('pending'\)/,
      "pending outbox button must satisfy 44x44px touch target requirement",
    );
    assert.match(
      indexContent,
      /min-h-\[44px\]\s+min-w-\[44px\][^>]*@click="toggleNegative/,
      "credit toggle button must satisfy 44x44px touch target requirement",
    );
    assert.match(
      indexContent,
      /:disabled="loading \|\| parentBucket === 'Income'"/,
      "credit toggle must be disabled for Income",
    );
    assert.match(
      indexContent,
      /:disabled="isNegative && b === 'Income'"/,
      "Income bucket must be disabled in credit mode",
    );
    assert.match(indexContent, /Refund \/ Credit/);
    assert.match(
      indexContent,
      /min-h-\[44px\][^>]*@click="selectSubcategory\(s\)"/,
      "subcategory chips must satisfy 44px touch target requirement",
    );
  });
});

describe("Currency selection and display", () => {
  it("provides accessible currency controls and labels activity in the stored currency", () => {
    const indexPath = path.join(ROOT_DIR, "src", "pages", "index.astro");
    const activityPath = path.join(ROOT_DIR, "src", "pages", "activity.astro");
    const indexContent = fs.readFileSync(indexPath, "utf-8");
    const activityContent = fs.readFileSync(activityPath, "utf-8");

    assert.match(indexContent, /aria-label="Transaction currency"/);
    assert.match(indexContent, /@click="setCurrency\('USD'\)"/);
    assert.match(indexContent, /x-for="c in fxCurrencies"/);
    assert.match(indexContent, /@click="setCurrency\(c\)"/);

    const currencyButtons = [
      ...indexContent.matchAll(/<button[^>]*@click="setCurrency\((?:'USD'|c)\)"[^>]*>/g),
    ].map(([button]) => button);
    assert.strictEqual(currencyButtons.length, 2);
    for (const button of currencyButtons) {
      assert.match(button, /min-h-\[44px\]/);
      assert.match(button, /min-w-\[44px\]/);
    }
    assert.match(indexContent, /:aria-pressed="currency === 'USD'"/);
    assert.match(indexContent, /:aria-pressed="currency === c"/);

    assert.match(activityContent, /tx\.currency !== 'USD'/);
    assert.match(activityContent, /x-text="tx\.currency"/);
    assert.match(activityContent, /formatActivityAmount\(tx\)/);
    assert.match(activityContent, /formatActivityGross\(tx\)/);
    assert.match(activityContent, /formatActivityAmount\(pendingDeleteTx\)/);
  });
});

describe("Intake text input assistance", () => {
  it("gives the custom card input a persistent accessible name", () => {
    const markup = fs.readFileSync(path.join(ROOT_DIR, "src/pages/index.astro"), "utf-8");
    const input = [...markup.matchAll(/<input\b[^>]*>/g)]
      .map(([tag]) => tag)
      .find((tag) => tag.includes('x-model="customCardInput"'));
    assert.ok(input);
    assert.match(input, /aria-label="Custom card name"/);
  });

  it("keeps merchant options at least 44px high within the scrollable list", () => {
    const markup = fs.readFileSync(path.join(ROOT_DIR, "src/pages/index.astro"), "utf-8");
    const option = markup.match(/<li\b[\s\S]*?role="option"[\s\S]*?<\/li>/)?.[0];
    assert.ok(option);
    assert.match(option, /min-h-\[44px\]/);
    assert.match(option, /@click="chooseMerchantSuggestion\(s\); \$refs\.merchantInput\.blur\(\)"/);
    assert.match(markup, /max-h-48 overflow-y-auto/);
  });

  it("announces the full amount and credit mode in a named polite status region", () => {
    const markup = fs.readFileSync(path.join(ROOT_DIR, "src/pages/index.astro"), "utf-8");
    const region = markup.match(
      /<div\b[^>]*role="status"[^>]*aria-label="Transaction amount"[\s\S]*?<\/div>/,
    )?.[0];
    assert.ok(region);
    assert.match(region, /aria-live="polite"/);
    assert.match(region, /aria-atomic="true"/);
    assert.match(region, /class="sr-only" x-text="isNegative \? 'Credit of ' : ''"/);
    assert.match(region, /currency \+ ' ' \+ formattedAmount/);
  });

  it("configures native text assistance attributes on merchant, card, and token inputs", () => {
    const indexPath = path.join(ROOT_DIR, "src", "pages", "index.astro");
    const indexContent = fs.readFileSync(indexPath, "utf-8");
    const inputTags = [...indexContent.matchAll(/<input\b[^>]*>/g)].map(([input]) => input);
    const commonAttributes = [
      'autocomplete="off"',
      'autocorrect="off"',
      'spellcheck="false"',
    ] as const;
    const fields = [
      {
        name: "merchant",
        selector: 'id="merchant-input"',
        autocapitalize: 'autocapitalize="words"',
      },
      {
        name: "custom card",
        selector: 'x-model="customCardInput"',
        autocapitalize: 'autocapitalize="off"',
      },
      {
        name: "API token",
        selector: 'id="api-token-input"',
        autocapitalize: 'autocapitalize="off"',
      },
    ] as const;

    for (const field of fields) {
      const input = inputTags.find((tag) => tag.includes(field.selector));
      assert.ok(input, `index.astro must declare the ${field.name} input`);
      for (const attribute of commonAttributes) {
        assert.ok(input.includes(attribute), `${field.name} input must include ${attribute}`);
      }
      assert.ok(
        input.includes(field.autocapitalize),
        `${field.name} input must include ${field.autocapitalize}`,
      );
    }
  });

  it("declares combobox and listbox accessibility attributes on merchant input and dropdown", () => {
    const indexPath = path.join(ROOT_DIR, "src", "pages", "index.astro");
    const indexContent = fs.readFileSync(indexPath, "utf-8");

    const inputMatch = indexContent.match(/<input[\s\S]*?id="merchant-input"[\s\S]*?\/>/);
    assert.ok(inputMatch, "merchant input must exist");
    const merchantInput = inputMatch[0];

    assert.match(
      merchantInput,
      /placeholder="Merchant name\.\.\."/,
      "merchant input must specify placeholder 'Merchant name...'",
    );
    assert.match(merchantInput, /role="combobox"/, "merchant input must declare combobox role");
    assert.match(
      merchantInput,
      /x-model="merchant"/,
      "merchant input must bind x-model='merchant'",
    );
    assert.match(
      merchantInput,
      /aria-autocomplete="list"/,
      "merchant input must declare aria-autocomplete list",
    );
    assert.match(
      merchantInput,
      /:aria-expanded="merchantSuggestionsOpen && merchantSuggestions\.length > 0"/,
      "merchant input must bind aria-expanded",
    );
    assert.match(
      merchantInput,
      /aria-controls="merchant-suggestions-list"/,
      "merchant input must link to suggestions list via aria-controls",
    );
    assert.match(
      merchantInput,
      /:aria-activedescendant="highlightedMerchantIndex >= 0 \? `merchant-opt-\$\{highlightedMerchantIndex\}` : undefined"/,
      "merchant input must bind aria-activedescendant",
    );
    assert.match(
      merchantInput,
      /@keydown="handleMerchantKeydown\(\$event\)"/,
      "merchant input must handle keyboard navigation",
    );

    assert.match(
      indexContent,
      /id="merchant-suggestions-list"[^>]*role="listbox"/,
      "merchant suggestions must declare listbox role",
    );
    assert.match(indexContent, /role="option"/, "suggestions items must declare option role");
    assert.doesNotMatch(
      indexContent,
      /<li[^>]*role="option"[^>]*>\s*<button/s,
      "option elements must not contain nested button elements",
    );
    assert.match(
      indexContent,
      /@click\.outside="closeMerchantSuggestions\(\)"/,
      "merchant container must dismiss dropdown on outside clicks",
    );

    // Pill row and Other... button must not exist
    assert.doesNotMatch(
      indexContent,
      /frequentMerchants/,
      "merchant section must not render frequent merchant pill buttons",
    );
    assert.doesNotMatch(
      indexContent,
      /toggleCustomMerchant\(\)/,
      "merchant section must not contain an Other... toggle button",
    );
  });
});

describe("Standalone iOS PWA Viewport and Touch Handling (Issue #105)", () => {
  it("Layout.astro configures interactive-widget=resizes-content and viewport-fit=cover", () => {
    const layoutContent = fs.readFileSync(LAYOUT_PATH, "utf-8");
    assert.match(
      layoutContent,
      /<meta\s+[^>]*name=["']viewport["'][^>]*content=["'][^"']*viewport-fit=cover[^"']*["']/s,
      "Layout.astro must include viewport-fit=cover",
    );
    assert.match(
      layoutContent,
      /<meta\s+[^>]*name=["']viewport["'][^>]*content=["'][^"']*interactive-widget=resizes-content[^"']*["']/s,
      "Layout.astro must include interactive-widget=resizes-content",
    );
  });

  it("global.css configures touch-action: manipulation and transparent tap highlight for responsive tapping", () => {
    const cssPath = path.join(ROOT_DIR, "src", "styles", "global.css");
    const cssContent = fs.readFileSync(cssPath, "utf-8");

    assert.match(
      cssContent,
      /button[^}]*touch-action:\s*manipulation/s,
      "global.css must apply touch-action: manipulation to buttons",
    );
    assert.match(
      cssContent,
      /button[^}]*-webkit-tap-highlight-color:\s*transparent/s,
      "global.css must eliminate tap highlight color on buttons",
    );
    assert.match(
      cssContent,
      /html,\s*body\s*\{[^}]*-webkit-tap-highlight-color:\s*transparent/s,
      "global.css must eliminate tap highlight color globally on html, body",
    );
  });

  it("index.astro ensures the keypad action button is padded above iOS home indicator and meets touch targets", () => {
    const indexPath = path.join(ROOT_DIR, "src", "pages", "index.astro");
    const indexContent = fs.readFileSync(indexPath, "utf-8");

    assert.match(
      indexContent,
      /<footer[^>]*class="[^"]*pb-safe[^"]*"[^>]*>/,
      "footer must include pb-safe to keep submit button clear of iOS home bar",
    );

    const submitBtnMatch = indexContent.match(
      /<button[\s\S]*?@click="submitTransaction\(\)"[\s\S]*?>/s,
    );
    assert.ok(submitBtnMatch, "submit button must exist");
    assert.match(
      submitBtnMatch[0],
      /min-h-\[44px\]/,
      "submit button must satisfy minimum 44px touch target requirement",
    );
  });

  it("prevents intake header wrapping on narrow viewports while preserving touch targets across themes (Issue #157)", () => {
    const indexPath = path.join(ROOT_DIR, "src", "pages", "index.astro");
    const indexContent = fs.readFileSync(indexPath, "utf-8");

    const headerMatch = indexContent.match(/<header\b[^>]*>/);
    assert.ok(headerMatch, "index.astro must contain a <header> element");
    const headerTag = headerMatch[0];

    assert.doesNotMatch(
      headerTag,
      /\bflex-wrap\b/,
      "header must not use flex-wrap to avoid multi-line shift on narrow viewports",
    );
    assert.match(headerTag, /\bflex-none\b/, "header must maintain flex-none docking");
    assert.match(
      headerTag,
      /\bjustify-between\b/,
      "header must distribute logo, date chip, and actions across a single row",
    );

    assert.match(
      indexContent,
      /<div[^>]*aria-label="SnapTally"/,
      "logo container must provide accessible aria-label",
    );
    assert.match(
      indexContent,
      /<span[^>]*class="[^"]*hidden\s+sm:inline[^"]*"[^>]*>SnapTally<\/span>/,
      "logo text must hide on compact viewports and display on sm screens",
    );

    assert.match(
      indexContent,
      /<button[^>]*class="[^"]*min-h-\[44px\][^"]*"[^>]*>\s*<IconCalendar/s,
      "date chip button must satisfy min-h-[44px] touch target requirement",
    );
    assert.match(
      indexContent,
      /<a[^>]*href="\/activity"[^>]*min-h-\[44px\]\s+min-w-\[44px\]/,
      "activity link must satisfy 44x44px touch target requirement",
    );
    const settingsBtnMatch = indexContent.match(/<button[^>]*@click="openSettings\(\)"[^>]*>/);
    assert.ok(settingsBtnMatch, "settings button must exist");
    assert.match(
      settingsBtnMatch[0],
      /min-h-\[44px\]/,
      "settings button must satisfy 44px min height",
    );
    assert.match(
      settingsBtnMatch[0],
      /min-w-\[44px\]/,
      "settings button must satisfy 44px min width",
    );
  });
});

describe("Configurable UI Themes and Appearance", () => {
  it("Layout.astro executes external blocking script /theme-init.js to prevent theme FOUC before first paint", () => {
    const layoutContent = fs.readFileSync(LAYOUT_PATH, "utf-8");
    const themeInitPath = path.join(ROOT_DIR, "public", "theme-init.js");
    const themeInitContent = fs.readFileSync(themeInitPath, "utf-8");

    assert.strictEqual(fs.existsSync(themeInitPath), true, "public/theme-init.js must exist");
    assert.match(
      layoutContent,
      /<script\s+is:inline\s+src="\/theme-init\.js"><\/script>/,
      "Layout.astro must load external blocking script /theme-init.js",
    );
    assert.match(
      themeInitContent,
      /snaptally_theme_style/,
      "theme-init.js must read snaptally_theme_style",
    );
    assert.match(
      themeInitContent,
      /snaptally_color_scheme/,
      "theme-init.js must read snaptally_color_scheme",
    );
    assert.match(
      themeInitContent,
      /document\.documentElement\.setAttribute\("data-theme-style",\s*"flat"\)/,
      "theme-init.js must set data-theme-style attribute",
    );
    assert.match(
      themeInitContent,
      /document\.documentElement\.setAttribute\("data-theme",\s*scheme\)/,
      "theme-init.js must set data-theme attribute",
    );
    assert.match(
      layoutContent,
      /<html[^>]+class="[^"]*neu-surface/,
      "Layout.astro must apply neu-surface to html to match document canvas",
    );
    assert.match(
      themeInitContent,
      /metaLight\??\.setAttribute\("content",\s*lightColor\)/,
      "theme-init.js must synchronize light theme-color meta tag",
    );
    assert.match(
      themeInitContent,
      /metaDark\??\.setAttribute\("content",\s*darkColor\)/,
      "theme-init.js must synchronize dark theme-color meta tag",
    );
  });

  it("global.css declares modern minimal flat theme tokens and component overrides", () => {
    const cssPath = path.join(ROOT_DIR, "src", "styles", "global.css");
    const cssContent = fs.readFileSync(cssPath, "utf-8");

    assert.match(
      cssContent,
      /html,\s*body\s*\{[^}]*background-color:\s*var\(--neu-surface\);/s,
      "global.css must bind background-color: var(--neu-surface) on html, body",
    );
    assert.match(
      cssContent,
      /:root,\s*\[data-theme\]\s*\{[^}]*--root-bg:\s*var\(--neu-surface\);/s,
      "global.css must bind --root-bg: var(--neu-surface) to override DaisyUI root canvas color",
    );

    assert.match(
      cssContent,
      /\[data-theme-style="flat"\]\s*\{[^}]*--neu-surface:\s*#f8fafc;/s,
      "global.css must declare light flat surface token",
    );
    assert.match(
      cssContent,
      /\[data-theme-style="flat"\]\s*\{[^}]*--neu-border:\s*#e2e8f0;/s,
      "global.css must declare light flat border token",
    );
    assert.match(
      cssContent,
      /\[data-theme="dark"\]\[data-theme-style="flat"\][^{]*\{[^}]*--neu-surface:\s*#0f172a;/s,
      "global.css must declare dark flat surface token",
    );
    assert.match(
      cssContent,
      /\[data-theme-style="flat"\]\s+\.neu-raised[^{]*\{[^}]*box-shadow:\s*0\s+1px\s+2px\s+0/s,
      "global.css must override .neu-raised for flat theme",
    );
    assert.match(
      cssContent,
      /\[data-theme-style="flat"\]\s+\.neu-inset[^{]*\{[^}]*background-color:\s*var\(--neu-surface-recessed\);/s,
      "global.css must override .neu-inset for flat theme",
    );
    assert.match(
      cssContent,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\[data-theme-style="flat"\]\s+\.neu-key[^}]*\[data-theme-style="flat"\]\s+\.neu-pressed/s,
      "global.css must preserve reduced-motion overrides for modern minimal flat theme",
    );
  });

  it("index.astro provides accessible theme style and color scheme controls with 44px touch targets", () => {
    const indexPath = path.join(ROOT_DIR, "src", "pages", "index.astro");
    const indexContent = fs.readFileSync(indexPath, "utf-8");

    assert.match(
      indexContent,
      /aria-labelledby="settings-dialog-title"/,
      "Settings modal must have accessible label",
    );
    assert.match(
      indexContent,
      /aria-label="Theme style selection"/,
      "Theme style controls must declare accessible group label",
    );
    assert.match(
      indexContent,
      /aria-label="Color scheme selection"/,
      "Color scheme controls must declare accessible group label",
    );

    assert.match(indexContent, /@click="setThemeStyle\('neumorphic'\)"/);
    assert.match(indexContent, /@click="setThemeStyle\('flat'\)"/);
    assert.match(indexContent, /@click="setColorScheme\('system'\)"/);
    assert.match(indexContent, /@click="setColorScheme\('light'\)"/);
    assert.match(indexContent, /@click="setColorScheme\('dark'\)"/);

    const themeButtons = [
      ...indexContent.matchAll(
        /<button[^>]*@click="(?:setThemeStyle|setColorScheme)\([^"]+\)"[^>]*>/g,
      ),
    ].map(([btn]) => btn);

    assert.strictEqual(
      themeButtons.length,
      5,
      "index.astro must declare 5 theme setting buttons (2 styles, 3 schemes)",
    );

    for (const btn of themeButtons) {
      assert.match(
        btn,
        /min-h-\[44px\]/,
        "Every theme selector button must have min-h-[44px] for touch target compliance",
      );
      assert.match(
        btn,
        /:aria-pressed=/,
        "Every theme selector button must bind aria-pressed state",
      );
    }
  });
});

describe("Settings native modal lifecycle", () => {
  it("uses a native modal with cancellation, initial focus and trigger restoration", () => {
    const indexContent = fs.readFileSync(path.join(ROOT_DIR, "src/pages/index.astro"), "utf-8");
    const dialog = indexContent.match(
      /<dialog[^>]*aria-labelledby="settings-dialog-title"[^>]*>/,
    )?.[0];
    assert.ok(dialog);
    assert.match(dialog, /\$el\.showModal\(\)/);
    assert.match(dialog, /\$el\.close\(\)/);
    assert.match(dialog, /@cancel\.prevent="closeSettings\(\)"/);
    assert.match(dialog, /@close="closeSettings\(\); \$refs\.settingsTrigger\.focus\(\)"/);
    assert.doesNotMatch(dialog, /modal-open/);
    assert.match(indexContent, /x-ref="settingsTrigger"/);
    assert.match(indexContent, /aria-label="Close Settings"\s+autofocus/);
  });
});
