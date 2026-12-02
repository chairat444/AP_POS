<script setup lang="ts">
import { hasAdminMenu } from "@ap-pos/shared";

type NavItem = {
  to: string;
  label: string;
  icon: string;
  exact?: boolean;
  menu?: string;
  adminOnly?: boolean;
};

type NavGroup = {
  id: string;
  label: string;
  icon: string;
  items: NavItem[];
};

const route = useRoute();
const config = useRuntimeConfig();
const { user, logout, token, fetchMe } = useAuth();
const { get, assetUrl } = useAdminApi();
const appName = computed(() => String(config.public.appName || "AP POS Admin"));
const appShort = computed(() => String(config.public.appShortName || "AP"));

const brandName = ref("");
const brandLogo = ref("");
const displayName = computed(() => brandName.value || appName.value);
const logoSrc = computed(() =>
  brandLogo.value ? assetUrl(brandLogo.value) : "/favicon.png",
);

async function loadBranding() {
  try {
    const data = await get<{
      branding?: { storeName?: string; logoUrl?: string | null };
    }>("/settings");
    brandName.value = data.branding?.storeName?.trim() || "";
    brandLogo.value = data.branding?.logoUrl || "";
  } catch {
    /* ignore */
  }
}

const SIDEBAR_KEY = "ap-admin-sidebar-collapsed";

function readCollapsed() {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === "1";
  } catch {
    return false;
  }
}

const collapsed = ref(import.meta.client ? readCollapsed() : false);
const navOpen = ref(false);
const isMobileNav = ref(false);
let mobileMq: MediaQueryList | null = null;

function persistCollapsed() {
  try {
    localStorage.setItem(SIDEBAR_KEY, collapsed.value ? "1" : "0");
  } catch {
    /* ignore */
  }
}

function toggleSidebar() {
  if (isMobileNav.value) {
    navOpen.value = !navOpen.value;
    return;
  }
  collapsed.value = !collapsed.value;
  persistCollapsed();
}

function openNav() {
  navOpen.value = true;
}

function closeNav() {
  navOpen.value = false;
}

function syncMobileNav() {
  const mobile = Boolean(mobileMq?.matches);
  isMobileNav.value = mobile;
  if (!mobile) navOpen.value = false;
}

function canSeeItem(item: NavItem) {
  if (item.adminOnly) return user.value?.role === "admin";
  if (!item.menu) return true;
  return hasAdminMenu(user.value?.menus, item.menu);
}

onMounted(() => {
  void loadBranding();
  if (token.value) void fetchMe();
  if (!import.meta.client) return;
  mobileMq = window.matchMedia("(max-width: 960px)");
  syncMobileNav();
  mobileMq.addEventListener("change", syncMobileNav);
});

watch(
  () => route.path,
  (p) => {
    closeNav();
    if (p.startsWith("/settings")) void loadBranding();
  },
);

watch(navOpen, (open) => {
  if (!import.meta.client) return;
  document.body.style.overflow = open ? "hidden" : "";
});

onBeforeUnmount(() => {
  mobileMq?.removeEventListener("change", syncMobileNav);
  if (import.meta.client) document.body.style.overflow = "";
});

const dashboard: NavItem = {
  to: "/",
  label: "แดชบอร์ด",
  icon: "home",
  exact: true,
};

const groups: NavGroup[] = [
  {
    id: "catalog",
    label: "สินค้า",
    icon: "box",
    items: [
      { to: "/products", label: "รายการสินค้า", icon: "box", menu: "products" },
      { to: "/products/quick", label: "สินค้าด่วน", icon: "zap", menu: "products.quick" },
      { to: "/units", label: "หน่วยสินค้า", icon: "ruler", menu: "units" },
      { to: "/promos", label: "โปรโมชัน", icon: "tag", menu: "promos" },
    ],
  },
  {
    id: "sales",
    label: "ขาย",
    icon: "receipt",
    items: [
      { to: "/sales", label: "บิลขาย", icon: "receipt", menu: "sales" },
      { to: "/shifts", label: "รอบกะ / เงินสด", icon: "shift", menu: "shifts" },
    ],
  },
  {
    id: "reports",
    label: "รายงาน",
    icon: "chart",
    items: [
      { to: "/reports", label: "สรุปยอดขาย", icon: "chart", menu: "reports" },
      { to: "/reports/profit", label: "กำไร", icon: "chart", menu: "reports.profit" },
      { to: "/reports/cashflow", label: "รายรับ–รายจ่าย", icon: "coin", menu: "reports.cashflow" },
      { to: "/reports/commission", label: "ค่าแรงและค่าคอม", icon: "coin", menu: "reports.commission" },
    ],
  },
  {
    id: "finance",
    label: "บัญชี / จัดซื้อ",
    icon: "coin",
    items: [
      { to: "/cash-book", label: "สมุดรายวัน", icon: "coin", menu: "cash-book" },
      {
        to: "/cash-book/reconcile",
        label: "เทียบเงิน",
        icon: "coin",
        menu: "cash-book.reconcile",
      },
      { to: "/expenses", label: "ค่าใช้จ่ายหน้าร้าน", icon: "coin", menu: "expenses" },
      { to: "/expenses/categories", label: "ประเภทค่าใช้จ่ายหน้าร้าน", icon: "tag", menu: "expenses.categories" },
      { to: "/purchases", label: "แผงสรุปซื้อของ", icon: "box", menu: "purchases" },
      { to: "/purchases/catalog", label: "รายการซื้อของ", icon: "box", menu: "purchases.catalog" },
    ],
  },
  {
    id: "members",
    label: "สมาชิก",
    icon: "user",
    items: [
      { to: "/members", label: "รายชื่อสมาชิก", icon: "user", menu: "members" },
      { to: "/members/points", label: "ประวัติแต้ม", icon: "coin", menu: "members.points" },
    ],
  },
  {
    id: "org",
    label: "องค์กร",
    icon: "users",
    items: [
      { to: "/branches", label: "สาขา", icon: "store", menu: "branches" },
      { to: "/terminals", label: "เครื่อง POS", icon: "terminal", menu: "terminals" },
      { to: "/staff", label: "พนักงาน", icon: "badge", adminOnly: true },
    ],
  },
  {
    id: "settings",
    label: "ตั้งค่า",
    icon: "settings",
    items: [
      { to: "/settings/branding", label: "โลโก้ร้าน", icon: "store", menu: "settings.branding" },
      { to: "/settings/points", label: "ตั้งค่าแต้ม", icon: "coin", menu: "settings.points" },
      { to: "/settings/display", label: "ตั้งค่าจอ", icon: "terminal", menu: "settings.display" },
      { to: "/settings/keybindings", label: "คีย์ลัด POS", icon: "terminal", menu: "settings.keybindings" },
      { to: "/settings/backup", label: "สำรอง DB", icon: "settings", menu: "settings.backup" },
    ],
  },
];

const visibleGroups = computed(() =>
  groups
    .map((g) => ({ ...g, items: g.items.filter(canSeeItem) }))
    .filter((g) => g.items.length > 0),
);

const flatItems = computed(() => [
  dashboard,
  ...visibleGroups.value.flatMap((g) => g.items),
]);

const openGroups = ref<Record<string, boolean>>(
  Object.fromEntries(groups.map((g) => [g.id, false])),
);

const crumb = computed(() => {
  const hit = [...flatItems.value]
    .slice()
    .reverse()
    .find((n) =>
      n.exact
        ? route.path === n.to
        : route.path === n.to || route.path.startsWith(`${n.to}/`),
    );
  return hit && hit.to !== "/" ? hit.label : "";
});

function isActive(to: string, exact = false) {
  if (exact || to === "/") return route.path === to;
  // กัน /members ไฮไลต์ตอนอยู่ /members/points · /cash-book ตอนอยู่ /cash-book/reconcile
  if (
    to === "/products" ||
    to === "/reports" ||
    to === "/members" ||
    to === "/expenses" ||
    to === "/purchases" ||
    to === "/cash-book"
  ) {
    return route.path === to;
  }
  return route.path === to || route.path.startsWith(`${to}/`);
}

function isGroupActive(group: NavGroup) {
  return group.items.some((i) => isActive(i.to, i.exact));
}

/** เปิดได้ทีละกลุ่ม (accordion) — ถ้า sidebar ยุบอยู่ ให้ขยายก่อน */
function toggleGroup(id: string) {
  if (collapsed.value && !isMobileNav.value) {
    collapsed.value = false;
    persistCollapsed();
    openGroups.value = Object.fromEntries(
      visibleGroups.value.map((g) => [g.id, g.id === id]),
    );
    return;
  }
  const nextOpen = !openGroups.value[id];
  openGroups.value = Object.fromEntries(
    visibleGroups.value.map((g) => [g.id, nextOpen && g.id === id]),
  );
}

watch(
  () => route.path,
  () => {
    const activeId = visibleGroups.value.find((g) => isGroupActive(g))?.id ?? null;
    openGroups.value = Object.fromEntries(
      visibleGroups.value.map((g) => [g.id, g.id === activeId]),
    );
  },
  { immediate: true },
);

async function onLogout() {
  logout();
  await navigateTo("/login");
}
</script>

<template>
  <div
    class="ui-shell"
    :class="{
      'is-collapsed': collapsed && !isMobileNav,
      'is-nav-open': navOpen,
      'is-mobile-nav': isMobileNav,
    }"
  >
    <div
      v-if="navOpen"
      class="ui-nav-backdrop"
      aria-hidden="true"
      @click="closeNav"
    />

    <aside
      id="admin-sidebar"
      class="ui-sidebar"
      :aria-hidden="isMobileNav ? (!navOpen).toString() : undefined"
    >
      <div class="ui-sidebar__brand">
        <NuxtLink
          to="/"
          class="ui-sidebar__brand-link"
          :title="displayName"
          @click="closeNav"
        >
          <img
            class="ui-sidebar__brand-logo"
            :src="logoSrc"
            alt=""
            width="36"
            height="36"
          />
          <div class="ui-sidebar__brand-text">
            <span class="ui-sidebar__brand-full">{{ displayName }}</span>
            <span class="ui-sidebar__brand-short" aria-hidden="true">{{
              appShort
            }}</span>
          </div>
        </NuxtLink>
        <button
          type="button"
          class="ui-sidebar__collapse ui-sidebar__collapse--desktop"
          :title="collapsed ? 'ขยายเมนู' : 'ยุบเมนู'"
          :aria-label="collapsed ? 'ขยายเมนู' : 'ยุบเมนู'"
          :aria-expanded="!collapsed"
          @click="toggleSidebar"
        >
          <span aria-hidden="true">{{ collapsed ? "»" : "«" }}</span>
        </button>
        <button
          type="button"
          class="ui-sidebar__collapse ui-sidebar__collapse--mobile"
          title="ปิดเมนู"
          aria-label="ปิดเมนู"
          @click="closeNav"
        >
          <span aria-hidden="true">✕</span>
        </button>
      </div>

      <nav class="ui-sidebar__nav" aria-label="เมนูหลัก">
        <div class="ui-sidebar__nav-main">
          <NuxtLink
            :to="dashboard.to"
            class="ui-nav-top"
            :class="{ 'is-active': isActive(dashboard.to, true) }"
            :title="dashboard.label"
            @click="closeNav"
          >
            <UiNavIcon :name="dashboard.icon" class="ui-nav-top__icon" />
            <span class="ui-nav-top__text">{{ dashboard.label }}</span>
          </NuxtLink>

          <div
            v-for="group in visibleGroups"
            :key="group.id"
            class="ui-nav-group"
            :class="{ 'is-open': openGroups[group.id] }"
          >
            <button
              type="button"
              class="ui-nav-group__head"
              :title="group.label"
              @click="toggleGroup(group.id)"
            >
              <UiNavIcon :name="group.icon" class="ui-nav-group__icon" />
              <span class="ui-nav-group__label">{{ group.label }}</span>
              <span class="ui-nav-group__chevron" aria-hidden="true">
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M5 7.5 10 12.5 15 7.5" />
                </svg>
              </span>
            </button>
            <ul v-show="openGroups[group.id]" class="ui-nav-tree">
              <li v-for="item in group.items" :key="item.to">
                <NuxtLink
                  :to="item.to"
                  class="ui-nav-link"
                  :class="{ 'is-active': isActive(item.to, item.exact) }"
                  :title="item.label"
                  @click="closeNav"
                >
                  <UiNavIcon :name="item.icon" class="ui-nav-link__icon" />
                  <span class="ui-nav-link__text">{{ item.label }}</span>
                </NuxtLink>
              </li>
            </ul>
          </div>
        </div>
      </nav>
    </aside>

    <div class="ui-main">
      <header class="ui-topbar">
        <div class="ui-topbar__lead">
          <button
            type="button"
            class="ui-topbar__menu"
            aria-label="เปิดเมนู"
            :aria-expanded="navOpen"
            aria-controls="admin-sidebar"
            @click="openNav"
          >
            <span class="ui-topbar__menu-bars" aria-hidden="true">
              <span /><span /><span />
            </span>
          </button>
          <ol class="ui-breadcrumb">
            <li class="ui-breadcrumb__home">
              <NuxtLink to="/" class="ui-breadcrumb__link">หน้าแรก</NuxtLink>
            </li>
            <template v-if="crumb">
              <li class="ui-breadcrumb__sep">/</li>
              <li>
                <span class="ui-breadcrumb__link is-current">{{ crumb }}</span>
              </li>
            </template>
            <li v-else>
              <span class="ui-breadcrumb__link is-current">แดชบอร์ด</span>
            </li>
          </ol>
        </div>
        <div class="ui-topbar__user">
          <div class="ui-topbar__user-meta">
            <span class="ui-topbar__user-name">{{ user?.name || "Admin" }}</span>
            <span class="ui-topbar__user-role">
              {{ user?.code || "-" }} · {{ user?.role || "admin" }}
            </span>
          </div>
          <button type="button" class="ui-btn ui-btn--ghost ui-topbar__logout-btn" @click="onLogout">
            ออก
          </button>
        </div>
      </header>
      <main class="ui-content">
        <slot />
      </main>
    </div>
    <UiConfirmHost />
  </div>
</template>
