// ============================================
// 主逻辑：地图 + 云数据 + 评分评论 + 上传
// ============================================

// 校园中心坐标（湖南工商大学北校区，用户实测坐标）
var CENTER = { lng: 112.884257, lat: 28.311796 };

// 打开页面后停留下来的缩放级别（越大比例尺越大，看得越清楚）
var INITIAL_ZOOM = 17;          // 电脑端
var MOBILE_INITIAL_ZOOM = 16.5; // 手机端：整个校区 + 两个校门都能完整显示在屏幕内
// 开屏动画的起始缩放级别（更小的比例尺，随后平滑放大到校园中心）
var INTRO_START_ZOOM = 13;
// 系统开启“减弱动态效果”时跳过开屏缩放动画
var PREFERS_REDUCED_MOTION = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

// 当前屏幕尺寸下打开页面后应停留的缩放级别
function getInitialZoom() {
    return window.innerWidth <= 768 ? MOBILE_INITIAL_ZOOM : INITIAL_ZOOM;
}
// 开屏动画播放中（此时暂不渲染店铺大头针，避免缩放过程中挤成一团）
var introPlaying = false;

// 湖南工商大学北校区轮廓（百度坐标，由 OpenStreetMap 轮廓数据 WGS84→BD09 换算）
var CAMPUS_OUTLINE = [
    [112.883246, 28.308901], [112.883529, 28.309208], [112.883602, 28.309553],
    [112.883789, 28.310323], [112.883992, 28.310581], [112.884273, 28.310689],
    [112.884735, 28.310726], [112.885025, 28.310668], [112.885295, 28.310480],
    [112.885500, 28.310259], [112.885748, 28.309783], [112.888701, 28.310898],
    [112.888545, 28.311588], [112.887948, 28.313041], [112.887439, 28.313782],
    [112.883252, 28.313564], [112.880306, 28.313273], [112.882290, 28.308473]
];

// 校门位置（百度坐标，由百度地图 POI「湖南工商大学(北校区)-北门/西门」GCJ-02 换算为 BD09）
var CAMPUS_GATES = [
    // 北门放在门点下方（校内一侧），避免徽章盖住门外北侧一排店铺大头针
    { name: "北门", lng: 112.884534, lat: 28.313617, below: true },
    { name: "西门", lng: 112.881293, lat: 28.311301 }
];

// 各店铺的校友评分统计：{ shopId: { avg: "4.5", count: 3 } }
var reviewStats = {};

// 审核管理页：admin.local.js 里只保存口令与入口密钥的 SHA-256 摘要，不保存明文
var ADMIN_PASSWORD_HASH = String(window.ADMIN_PASSWORD_SHA256 || "").toLowerCase();
var ADMIN_ENTRY_HASH = String(window.ADMIN_ENTRY_SHA256 || "").toLowerCase();
// 摘要加盐（与 admin-tool.js 中保持一致）
var SHA_SALT_PWD = "hutb-foodmap:pwd:";
var SHA_SALT_ENTRY = "hutb-foodmap:entry:";
var SHA_SALT_TOKEN = "hutb-foodmap:token:";

// 当前会话的管理令牌：登录成功后由口令派生并存入 sessionStorage，仅用于调用数据库管理函数
var adminToken = "";

// 计算字符串的 SHA-256（64 位十六进制小写）。crypto.subtle 只在 https / localhost 等安全上下文可用
function sha256Hex(str) {
    if (!window.crypto || !window.crypto.subtle) {
        return Promise.reject(new Error("当前环境不支持安全校验"));
    }
    return window.crypto.subtle
        .digest("SHA-256", new TextEncoder().encode(str))
        .then(function (buf) {
            return Array.prototype.map.call(new Uint8Array(buf), function (b) {
                return ("0" + b.toString(16)).slice(-2);
            }).join("");
        });
}

// 判断当前地址是否带了正确的管理入口参数（?mgr=<入口密钥>），只比对摘要，不保存明文密钥
function isAdminEntryUrl() {
    if (!ADMIN_ENTRY_HASH) return Promise.resolve(false);
    var m = /(^|[?&])mgr=([^&]*)/.exec(window.location.search || "");
    if (!m) return Promise.resolve(false);
    var raw;
    try {
        raw = decodeURIComponent(m[2]);
    } catch (e) {
        return Promise.resolve(false);
    }
    return sha256Hex(SHA_SALT_ENTRY + raw)
        .then(function (hash) { return hash === ADMIN_ENTRY_HASH; })
        .catch(function () { return false; });
}

// 地图对象
var map;
// 所有标记点
var markers = [];
// 当前选中的分类
var currentCategory = "全部";
// 当前搜索关键词
var searchKeyword = "";
// 所有店铺数据（从云端读取）
var allShops = [];
// 云服务客户端
var cloud;
// 当前正在查看详情的店铺
var currentShop = null;
// 当前选中的店铺 id（地图大头针高亮：变大 + 高光描边）
var selectedShopId = null;

// 分类颜色（地图大头针用）
var CATEGORY_COLORS = {
    "正餐": "#e53935",   // 红
    "夜宵": "#f9a825",   // 黄
    "饮品": "#43a047",   // 绿
    "小吃": "#0abf9d"    // 青绿
};
// 食堂统一橙色（优先级高于分类）
var CANTEEN_COLOR = "#ff7043";
// 默认颜色
var DEFAULT_COLOR = "#0abf9d";

// 解析店铺的分类（支持 "夜宵,正餐" 这种多分类写法）
function getCategories(shop) {
    return (shop.category || "")
        .split(/[,，]/)
        .map(function (s) { return s.trim(); })
        .filter(function (s) { return s.length > 0; });
}

// ============================================
// 初始化云服务
// ============================================
function initCloud() {
    cloud = WorkBuddyCloud.createWorkBuddyCloud({
        endpoint: CLOUD_CONFIG.endpoint,
        oauthRelayBaseUrl: CLOUD_CONFIG.oauthRelayBaseUrl,
        publishableKey: CLOUD_CONFIG.publishableKey
    });
}

// ============================================
// 页面加载
// ============================================
window.onload = function () {
    if (typeof BMapGL === "undefined") {
        document.body.classList.remove("intro-prep", "intro-playing");
        alert("地图脚本加载失败，请检查网络或 AK 是否有效");
        return;
    }
    initCloud();
    initMap();
    loadShops();
    bindEvents();

    // 开屏动画：地图从较小比例尺平滑放大到北校区中心，同时左侧列表滑出
    startOpeningAnimation();

    // 地址带管理入口密钥时进入审核管理页
    isAdminEntryUrl().then(function (ok) {
        if (ok) openAdminPanel();
    });
};

// ============================================
// 地图初始化
// ============================================
function initMap() {
    map = new BMapGL.Map("map");
    var startZoom = PREFERS_REDUCED_MOTION ? getInitialZoom() : INTRO_START_ZOOM;
    map.centerAndZoom(new BMapGL.Point(CENTER.lng, CENTER.lat), startZoom);
    map.enableScrollWheelZoom(true);
    addCampusOutline();
    addCampusGates();

    // 屏幕旋转 / 窗口尺寸变化时让地图重新适配容器，避免比例尺错位
    window.addEventListener("resize", function () {
        if (map && typeof map.checkResize === "function") {
            map.checkResize();
        }
    });
}

// 在地图上突出显示北门、西门：呼吸光圈 + 深色校门徽章（常显文字，不参与分类筛选）
function addCampusGates() {
    var gateIconSvg =
        '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="#ffffff" ' +
        'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M2.5 14V3.5M13.5 14V3.5M1.5 6h13M2.5 9.5h11"/>' +
        "</svg>";

    CAMPUS_GATES.forEach(function (gate) {
        var point = new BMapGL.Point(gate.lng, gate.lat);

        // 顶部徽章：门形小图标 + 门名，始终显示
        var badge = new BMapGL.Label(
            '<div class="gate-badge' + (gate.below ? " below" : "") + '">' +
                '<span class="gate-badge-icon">' + gateIconSvg + "</span>" +
                '<span class="gate-badge-name">' + gate.name + "</span>" +
            "</div>",
            { position: point }
        );
        badge.setStyle({
            border: "none",
            background: "transparent",
            padding: "0",
            margin: "0",
            boxShadow: "none",
            zIndex: "2100"
        });
        map.addOverlay(badge);

        // 门点位置：白边青绿小圆点 + 呼吸光圈，指向校门精确位置
        var dot = new BMapGL.Label('<div class="gate-dot"></div>', { position: point });
        dot.setStyle({
            border: "none",
            background: "transparent",
            padding: "0",
            margin: "0",
            boxShadow: "none",
            zIndex: "2090"
        });
        map.addOverlay(dot);
    });
}

// 地图放大到位后，再等待这么久（毫秒）才让左侧列表滑出、标记淡入
var INTRO_REVEAL_DELAY = 200;

// 开屏动画：地图从较小比例尺放大到校区中心，放大完成后再等 0.2 秒，手机端左侧列表滑出
function startOpeningAnimation() {
    // 移除 intro-prep 后，手机端 CSS 过渡会把侧栏与箭头从左侧滑出来
    function revealSidebar() {
        document.body.classList.remove("intro-prep");
    }

    // 动画结束：显示校门标记（淡入）并渲染店铺大头针
    function finishIntro() {
        if (!introPlaying) return;
        introPlaying = false;
        document.body.classList.remove("intro-playing");
        renderMarkers();
    }

    if (PREFERS_REDUCED_MOTION) {
        document.body.classList.remove("intro-playing");
        revealSidebar();
        return;
    }

    introPlaying = true;

    setTimeout(function () {
        var finished = false;
        function finishOnce() {
            if (finished) return;
            finished = true;
            // 地图放大完成后先停 0.2 秒，再让列表滑出、校门与店铺标记淡入
            setTimeout(function () {
                revealSidebar();
                finishIntro();
            }, INTRO_REVEAL_DELAY);
        }

        // 百度地图原生平滑缩放：调用一次 centerAndZoom，地图会自己从起始级别平滑放大到目标级别
        var onIntroZoomEnd = function () {
            map.removeEventListener("zoomend", onIntroZoomEnd);
            finishOnce();
        };
        map.addEventListener("zoomend", onIntroZoomEnd);
        map.centerAndZoom(new BMapGL.Point(CENTER.lng, CENTER.lat), getInitialZoom());

        // 兜底：若 zoomend 未触发或动画被其他操作打断，最多约 2.1 秒后也结束开屏状态
        setTimeout(finishOnce, 1900);
    }, 220);
}

// 在北校区轮廓上叠一层加粗高亮的边界（发光描边 + 主描边 + 淡色填充）
function addCampusOutline() {
    var points = CAMPUS_OUTLINE.map(function (p) {
        return new BMapGL.Point(p[0], p[1]);
    });

    // 外圈柔光，让轮廓更醒目
    var halo = new BMapGL.Polygon(points, {
        strokeColor: "#0abf9d",
        strokeWeight: 14,
        strokeOpacity: 0.18,
        fillColor: "#0abf9d",
        fillOpacity: 0.02
    });
    map.addOverlay(halo);

    // 主轮廓线
    var outline = new BMapGL.Polygon(points, {
        strokeColor: "#0abf9d",
        strokeWeight: 4,
        strokeOpacity: 0.95,
        fillColor: "#0abf9d",
        fillOpacity: 0.09
    });
    map.addOverlay(outline);
}

// ============================================
// 平滑定位到某个点（缓动动画：中心 + 缩放）
// ============================================
var mapAnimId = null;

function animateMapTo(lng, lat, zoom, duration, onDone) {
    if (mapAnimId) {
        cancelAnimationFrame(mapAnimId);
        mapAnimId = null;
    }

    var startCenter = map.getCenter();
    var startZoom = map.getZoom();
    var startLng = startCenter.lng;
    var startLat = startCenter.lat;
    var startTime = performance.now();
    duration = duration || 600;

    function step(now) {
        var t = Math.min(1, (now - startTime) / duration);
        // easeInOutCubic 缓入缓出
        var e = t < 0.5
            ? 4 * t * t * t
            : 1 - Math.pow(-2 * t + 2, 3) / 2;

        var curLng = startLng + (lng - startLng) * e;
        var curLat = startLat + (lat - startLat) * e;
        var curZoom = startZoom + (zoom - startZoom) * e;

        map.centerAndZoom(new BMapGL.Point(curLng, curLat), curZoom);

        if (t < 1) {
            mapAnimId = requestAnimationFrame(step);
        } else {
            mapAnimId = null;
            if (onDone) onDone();
        }
    }

    mapAnimId = requestAnimationFrame(step);
}

// 列表点击定位时放大的级别（数值越大比例尺越大、越精确；20 为百度地图最大级别）
var SHOP_FOCUS_ZOOM = 20;

// 定位到某家店铺
function locateShop(shop, onDone) {
    animateMapTo(shop.lng, shop.lat, SHOP_FOCUS_ZOOM, 700, onDone);
}

// 收起 / 展开侧栏（同步按钮上的箭头状态）
function setSidebarCollapsed(collapsed) {
    var sidebar = document.getElementById("sidebar");
    var toggle = document.getElementById("toggle-sidebar");
    if (collapsed) {
        sidebar.classList.add("collapsed");
        toggle.classList.add("collapsed");
    } else {
        sidebar.classList.remove("collapsed");
        toggle.classList.remove("collapsed");
    }
    document.body.classList.toggle("sidebar-collapsed", collapsed);
}

// ============================================
// 从云端加载店铺
// ============================================
async function loadShops() {
    var { data, error } = await cloud.database
        .from("shops")
        .select("*")
        .order("id", { ascending: true });

    if (error) {
        console.error("加载店铺失败:", error);
        document.getElementById("shop-list").innerHTML =
            '<p style="color:#bbb;text-align:center;margin-top:40px;">数据加载失败，请稍后刷新</p>';
        return;
    }

    allShops = data || [];
    await loadReviewStats();
    buildFilterButtons();
    buildShopList();
    renderMarkers();
}

// ============================================
// 加载全部评论，统计每家店的校友评分（平均分 + 条数）
// ============================================
async function loadReviewStats() {
    var { data, error } = await cloud.database.from("reviews").select("*");
    if (error) {
        console.error("加载评分统计失败:", error);
        return;
    }

    var sums = {};
    (data || []).forEach(function (r) {
        if (!sums[r.shop_id]) sums[r.shop_id] = { sum: 0, count: 0 };
        sums[r.shop_id].sum += r.rating;
        sums[r.shop_id].count += 1;
    });

    reviewStats = {};
    Object.keys(sums).forEach(function (shopId) {
        var s = sums[shopId];
        reviewStats[shopId] = {
            avg: (s.sum / s.count).toFixed(1),
            count: s.count
        };
    });
}

// ============================================
// 筛选按钮
// ============================================
function buildFilterButtons() {
    var categories = ["全部"];
    allShops.forEach(function (shop) {
        getCategories(shop).forEach(function (cat) {
            if (categories.indexOf(cat) === -1) {
                categories.push(cat);
            }
        });
    });

    var container = document.getElementById("filter-buttons");
    container.innerHTML = "";

    categories.forEach(function (cat) {
        var btn = document.createElement("button");
        btn.className = "filter-btn" + (cat === currentCategory ? " active" : "");
        btn.textContent = cat;
        // 按钮的选中/悬停颜色跟随分类色：「全部」沿用主题青绿，其余用各自分类的颜色
        if (cat !== "全部") {
            var catColor = CATEGORY_COLORS[cat] || "#0abf9d";
            btn.style.setProperty("--cat-color", catColor);
            if (cat === "夜宵") {
                // 黄色太亮，悬停文字用深一档的琥珀色，选中时用深棕字保证看得清
                btn.style.setProperty("--cat-ink", "#a86a00");
                btn.setAttribute("data-contrast", "dark");
            } else {
                btn.style.setProperty("--cat-ink", catColor);
            }
        }
        btn.onclick = function () {
            currentCategory = cat;
            buildFilterButtons();
            buildShopList();
            renderMarkers();
        };
        container.appendChild(btn);
    });
}

// ============================================
// 获取过滤后的店铺（分类 + 搜索同时生效）
// ============================================
function getFilteredShops() {
    return allShops.filter(function (shop) {
        // 分类筛选（多分类店铺：任一分类命中即可）
        var matchCategory = currentCategory === "全部" ||
            getCategories(shop).indexOf(currentCategory) !== -1;
        // 搜索关键词（不区分大小写）
        var matchSearch = true;
        if (searchKeyword) {
            var kw = searchKeyword.toLowerCase();
            matchSearch = shop.name.toLowerCase().indexOf(kw) !== -1 ||
                (shop.desc_text && shop.desc_text.toLowerCase().indexOf(kw) !== -1);
        }
        return matchCategory && matchSearch;
    });
}

// ============================================
// 商家列表
// ============================================
function buildShopList() {
    var listEl = document.getElementById("shop-list");
    listEl.innerHTML = "";

    var filtered = getFilteredShops();

    filtered.forEach(function (shop) {
        var card = document.createElement("div");
        card.className = "shop-card";
        var canteenTag = shop.is_canteen ? '<span class="tag canteen">食堂</span>' : "";
        var catTag = getCategories(shop).map(function (cat) {
            var color = CATEGORY_COLORS[cat] || DEFAULT_COLOR;
            return '<span class="tag" style="background:' + color + '">' + cat + "</span>";
        }).join("");
        var stat = reviewStats[shop.id];
        var alumniHtml = stat
            ? '校友 <span class="alumni-inline">★ ' + stat.avg + "（" + stat.count + "条）</span>"
            : '校友 <span class="alumni-inline none">暂无评分</span>';

        card.innerHTML =
            '<div class="name">' + shop.name + canteenTag + catTag + "</div>" +
            '<div class="rating">百度 ★ ' + (shop.baidu_rating != null ? shop.baidu_rating : "—") +
            " · " + alumniHtml + "</div>";

        // 点击卡片：手机端先收起侧栏，高亮该店大头针，地图平滑定位，动画结束后打开详情
        card.onclick = function () {
            selectedShopId = shop.id;
            renderMarkers();
            if (window.innerWidth <= 768) {
                setSidebarCollapsed(true);
            }
            locateShop(shop, function () {
                openDetail(shop);
            });
        };

        listEl.appendChild(card);
    });

    if (filtered.length === 0) {
        listEl.innerHTML = '<p style="color:#bbb;text-align:center;margin-top:40px;">该分类暂无数据</p>';
    }
}

// ============================================
// 地图打点
// ============================================
function renderMarkers() {
    // 开屏动画进行中先不渲染大头针，等地图放大到位后再统一出现
    if (introPlaying) return;

    markers.forEach(function (m) { map.removeOverlay(m); });
    markers = [];

    var filtered = getFilteredShops();

    // 选中的店铺放到最后渲染，保证它盖在其他大头针上面
    filtered = filtered.slice().sort(function (a, b) {
        return (a.id === selectedShopId ? 1 : 0) - (b.id === selectedShopId ? 1 : 0);
    });

    filtered.forEach(function (shop) {
        var point = new BMapGL.Point(shop.lng, shop.lat);

        // 用清晰的 SVG 图标作为标记（分类用文字缩写，避免 emoji 发糊）
        var icon = buildMarkerIcon(shop, shop.id === selectedShopId);

        var marker = new BMapGL.Marker(point, { icon: icon });
        marker.addEventListener("click", function () {
            openDetail(shop);
        });

        map.addOverlay(marker);
        markers.push(marker);
    });
}

// ============================================
// 生成地图标记图标（纯色/拼色大头针，无文字）
// ============================================
// selected=true 时：图标放大 2 倍 + 黑色高光描边，方便在众多大头针里辨认
function buildMarkerIcon(shop, selected) {
    // 取颜色列表：食堂统一橙色；多分类时按分类拼色
    var colors;
    if (shop.is_canteen) {
        colors = [CANTEEN_COLOR];
    } else {
        colors = getCategories(shop).map(function (cat) {
            return CATEGORY_COLORS[cat] || DEFAULT_COLOR;
        });
        if (colors.length === 0) colors = [DEFAULT_COLOR];
    }

    // 构造填充：单色直接用；多色用硬分割渐变实现左右拼色
    var defs = "";
    var fillAttr;
    if (colors.length === 1) {
        fillAttr = colors[0];
    } else {
        var stops = "";
        colors.forEach(function (c, i) {
            var start = (i / colors.length * 100).toFixed(1);
            var end = ((i + 1) / colors.length * 100).toFixed(1);
            stops += '<stop offset="' + start + '%" stop-color="' + c + '"/>' +
                     '<stop offset="' + end + '%" stop-color="' + c + '"/>';
        });
        defs = '<defs><linearGradient id="pinGrad" x1="0%" y1="0%" x2="100%" y2="0%">' +
               stops + '</linearGradient></defs>';
        fillAttr = "url(#pinGrad)";
    }

    var w = selected ? 56 : 28;
    var h = selected ? 72 : 36;
    // viewBox 固定为 28x36，选中时通过放大 width/height 整体等比放大
    var pinPath = "M14 1.5 C7.8 1.5 3 6.3 3 12.5 C3 21 14 34.5 14 34.5 C14 34.5 25 21 25 12.5 C25 6.3 20.2 1.5 14 1.5 Z";

    // 选中态：底层画黑色外描边光晕（略透明），主描边也改为黑色
    var glow = selected
        ? '<path d="' + pinPath + '" fill="none" stroke="#000000" stroke-width="4" stroke-linejoin="round" opacity="0.45"/>'
        : "";

    var svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 28 36">' +
        defs +
        glow +
        '<path d="' + pinPath + '" ' +
        'fill="' + fillAttr + '" stroke="' + (selected ? "#000000" : "#ffffff") + '" stroke-width="' + (selected ? "2.2" : "2") + '" stroke-linejoin="round"/>' +
        '<circle cx="14" cy="12.5" r="' + (selected ? "4" : "3.2") + '" fill="#ffffff" fill-opacity="0.92"/>' +
        '</svg>';

    return new BMapGL.Icon(
        "data:image/svg+xml;utf8," + encodeURIComponent(svg),
        new BMapGL.Size(w, h),
        { anchor: new BMapGL.Size(w / 2, h) }
    );
}

// ============================================
// 打开详情弹窗（评分+评论）
// ============================================
async function openDetail(shop) {
    currentShop = shop;

    // 点地图上的大头针进来时，也把该店大头针高亮
    if (selectedShopId !== shop.id) {
        selectedShopId = shop.id;
        renderMarkers();
    }

    document.getElementById("detail-title").textContent = shop.name;

    // 百度地图导航链接（手机端会唤起百度地图 App）
    var navUrl = "https://api.map.baidu.com/direction?origin=" + encodeURIComponent("我的位置") +
        "&destination=latlng:" + shop.lat + "," + shop.lng + "|name:" + encodeURIComponent(shop.name) +
        "&mode=walking&region=" + encodeURIComponent("长沙") + "&output=html&src=webapp.hutb.foodmap";

    document.getElementById("detail-info").innerHTML =
        '<div class="detail-category">分类：' + getCategories(shop).join(" / ") +
        (shop.is_canteen ? "（食堂）" : "") + "</div>" +
        '<div class="detail-desc">' + (shop.desc_text || "暂无介绍") + "</div>" +
        '<a class="btn-nav" href="' + navUrl + '" target="_blank" rel="noopener noreferrer">🧭 去这里（百度地图导航）</a>';

    document.getElementById("baidu-rating").textContent =
        shop.baidu_rating != null ? "★ " + shop.baidu_rating : "暂无";

    document.getElementById("review-list").innerHTML =
        '<p style="color:#bbb;text-align:center;">加载中…</p>';

    // 每次打开详情时，手机的「写校友评价」先保持折叠
    var reviewForm = document.getElementById("review-form");
    if (reviewForm) reviewForm.classList.remove("expanded");
    var reviewToggle = document.getElementById("review-toggle");
    if (reviewToggle) reviewToggle.setAttribute("aria-expanded", "false");

    document.getElementById("detail-overlay").style.display = "flex";

    // 加载校友评分和评论
    await loadReviews(shop.id);
}

// ============================================
// 加载某店铺的校友评分和评论
// ============================================
async function loadReviews(shopId) {
    var { data, error } = await cloud.database
        .from("reviews")
        .select("*")
        .eq("shop_id", shopId)
        .order("created_at", { ascending: false });

    if (error) {
        console.error("加载评论失败:", error);
        document.getElementById("review-list").innerHTML =
            '<p style="color:#bbb;text-align:center;">评论加载失败</p>';
        document.getElementById("alumni-rating").textContent = "—";
        document.getElementById("alumni-count").textContent = "";
        return;
    }

    var reviews = data || [];

    // 计算平均分
    if (reviews.length > 0) {
        var sum = 0;
        reviews.forEach(function (r) { sum += r.rating; });
        var avg = (sum / reviews.length).toFixed(1);
        document.getElementById("alumni-rating").textContent = "★ " + avg;
        document.getElementById("alumni-count").textContent = "（" + reviews.length + " 人评分）";
    } else {
        document.getElementById("alumni-rating").textContent = "暂无";
        document.getElementById("alumni-count").textContent = "";
    }

    // 渲染评论列表
    var listEl = document.getElementById("review-list");
    listEl.innerHTML = "";
    if (reviews.length === 0) {
        listEl.innerHTML = '<p style="color:#bbb;text-align:center;">还没有评价，来抢沙发～</p>';
        return;
    }
    reviews.forEach(function (r) {
        var item = document.createElement("div");
        item.className = "review-item";
        var time = r.created_at ? new Date(r.created_at).toLocaleDateString("zh-CN") : "";
        item.innerHTML =
            '<div class="review-head">' +
            '<span class="review-nick">' + escapeHtml(r.nickname) + "</span>" +
            '<span class="review-star">★ ' + r.rating + "</span>" +
            '<span class="review-time">' + time + "</span>" +
            "</div>" +
            '<div class="review-content">' + escapeHtml(r.content || "") + "</div>";
        listEl.appendChild(item);
    });
}

// ============================================
// 发表评价
// ============================================
async function submitReview() {
    var nickname = document.getElementById("review-nickname").value.trim();
    var rating = parseFloat(document.getElementById("review-rating").value);
    var content = document.getElementById("review-content").value.trim();
    var msgEl = document.getElementById("review-msg");

    if (!nickname) {
        msgEl.textContent = "请填写昵称";
        msgEl.style.color = "#f56c6c";
        return;
    }
    if (!content) {
        msgEl.textContent = "请写下评价内容";
        msgEl.style.color = "#f56c6c";
        return;
    }

    var { error } = await cloud.database.from("reviews").insert({
        shop_id: currentShop.id,
        nickname: nickname,
        rating: rating,
        content: content
    });

    if (error) {
        msgEl.textContent = "发表失败，请重试";
        msgEl.style.color = "#f56c6c";
        console.error(error);
        return;
    }

    msgEl.textContent = "✅ 发表成功！";
    msgEl.style.color = "#67c23a";
    document.getElementById("review-content").value = "";
    document.getElementById("review-rating").value = "5";

    // 重新加载评论，并刷新列表上的校友评分
    await loadReviewStats();
    buildShopList();
    await loadReviews(currentShop.id);
}

// ============================================
// 提交美食点投稿
// ============================================
async function submitShop() {
    var name = document.getElementById("form-name").value.trim();
    var categoryBoxes = document.querySelectorAll("#form-category input:checked");
    var category = Array.prototype.map
        .call(categoryBoxes, function (c) { return c.value; })
        .join(",");
    var location = document.getElementById("form-location").value.trim();
    var desc = document.getElementById("form-desc").value.trim();
    var nickname = document.getElementById("form-nickname").value.trim();
    var msgEl = document.getElementById("form-msg");

    if (!name) { msgEl.textContent = "请填写店名"; msgEl.style.color = "#f56c6c"; return; }
    if (!category) { msgEl.textContent = "请至少选择一个分类"; msgEl.style.color = "#f56c6c"; return; }
    if (!location) { msgEl.textContent = "请填写大概位置"; msgEl.style.color = "#f56c6c"; return; }
    if (!nickname) { msgEl.textContent = "请填写你的昵称"; msgEl.style.color = "#f56c6c"; return; }

    var { error } = await cloud.database.from("submissions").insert({
        name: name,
        category: category,
        location_text: location,
        desc_text: desc,
        nickname: nickname,
        status: "pending"
    });

    if (error) {
        msgEl.textContent = "提交失败，请重试";
        msgEl.style.color = "#f56c6c";
        console.error(error);
        return;
    }

    msgEl.textContent = "✅ 提交成功！审核通过后会显示在地图上";
    msgEl.style.color = "#67c23a";

    // 清空表单
    document.getElementById("form-name").value = "";
    document.getElementById("form-desc").value = "";
    document.getElementById("form-nickname").value = "";
    document.getElementById("form-location").value = "";
    // 分类勾选恢复为只选中「正餐」
    document.querySelectorAll("#form-category input").forEach(function (c) {
        c.checked = (c.value === "正餐");
    });

    // 3秒后关闭弹窗
    setTimeout(function () {
        closeModal("modal-overlay");
        document.getElementById("form-msg").textContent = "";
    }, 2000);
}

// ============================================
// 抽签：这顿吃什么？
// ============================================
var LOTTERY_CATS = ["全部", "饮品", "正餐", "夜宵"];
var lotteryCategory = "全部";
var lotteryResult = null;
var lotteryFlicker = null;   // 滚动文字的定时器
var lotteryFinish = null;    // 停止滚动的定时器

// 某栏目下可抽的店铺
function getLotteryPool(cat) {
    return allShops.filter(function (shop) {
        return cat === "全部" || getCategories(shop).indexOf(cat) !== -1;
    });
}

// 打开抽签弹窗（重置到选栏目状态）
function openLottery() {
    stopLotterySpin();
    lotteryCategory = "全部";
    lotteryResult = null;
    document.getElementById("lottery-pick").style.display = "block";
    document.getElementById("lottery-stage").style.display = "none";
    document.getElementById("lottery-actions").style.display = "none";
    document.getElementById("lottery-slot").classList.remove("done");
    buildLotteryCategories();
    document.getElementById("lottery-overlay").style.display = "flex";
}

// 生成抽签栏目按钮
function buildLotteryCategories() {
    var wrap = document.getElementById("lottery-categories");
    wrap.innerHTML = "";

    LOTTERY_CATS.forEach(function (cat) {
        var btn = document.createElement("button");
        var pool = getLotteryPool(cat);
        btn.className = "lottery-cat-btn" + (cat === lotteryCategory ? " active" : "");
        btn.textContent = cat;
        btn.disabled = pool.length === 0;

        if (cat === lotteryCategory) {
            var color = cat === "全部" ? DEFAULT_COLOR : (CATEGORY_COLORS[cat] || DEFAULT_COLOR);
            btn.style.background = color;
            btn.style.borderColor = color;
            btn.style.color = "#fff";
        }

        btn.onclick = function () {
            lotteryCategory = cat;
            buildLotteryCategories();
        };
        wrap.appendChild(btn);
    });

    // 提示当前栏目可抽数量
    var pool = getLotteryPool(lotteryCategory);
    document.getElementById("lottery-count").textContent =
        pool.length > 0
            ? "「" + lotteryCategory + "」栏目共有 " + pool.length + " 家可抽"
            : "「" + lotteryCategory + "」栏目暂无店铺";
}

// 停止滚动动画（关闭弹窗时调用）
function stopLotterySpin() {
    if (lotteryFlicker) { clearInterval(lotteryFlicker); lotteryFlicker = null; }
    if (lotteryFinish) { clearTimeout(lotteryFinish); lotteryFinish = null; }
}

// 开始抽签动画
function startLotterySpin(duration) {
    stopLotterySpin();

    var pool = getLotteryPool(lotteryCategory);
    if (pool.length === 0) return;

    // “换一家”时不重复抽到刚才那家
    if (lotteryResult) {
        var others = pool.filter(function (s) { return s.id !== lotteryResult.id; });
        if (others.length > 0) pool = others;
    }

    var chosen = pool[Math.floor(Math.random() * pool.length)];
    lotteryResult = chosen;

    document.getElementById("lottery-pick").style.display = "none";
    document.getElementById("lottery-stage").style.display = "block";
    document.getElementById("lottery-actions").style.display = "none";

    var slot = document.getElementById("lottery-slot");
    var desc = document.getElementById("lottery-desc");
    slot.classList.remove("done");
    slot.textContent = "？";
    desc.textContent = "正在为你挑选…";

    // 文字快速滚动
    lotteryFlicker = setInterval(function () {
        var s = pool[Math.floor(Math.random() * pool.length)];
        slot.textContent = s.name;
    }, 70);

    // 到时停止并公布结果
    lotteryFinish = setTimeout(function () {
        clearInterval(lotteryFlicker);
        lotteryFlicker = null;
        lotteryFinish = null;

        slot.textContent = chosen.name;
        slot.classList.add("done");
        desc.textContent = "分类：" + getCategories(chosen).join(" / ") +
            (chosen.desc_text ? " · " + chosen.desc_text : "");
        document.getElementById("lottery-actions").style.display = "flex";
    }, duration || 3000);
}

// 接受抽签结果：关闭弹窗并在图上定位
function acceptLottery() {
    var shop = lotteryResult;
    stopLotterySpin();
    closeModal("lottery-overlay");
    if (shop) {
        locateShop(shop);
    }
}

// ============================================
// 审核管理页
// ============================================
var approveSub = null;
var approveMap = null;
var approveMarker = null;

// 打开管理面板
function openAdminPanel() {
    document.getElementById("admin-panel").style.display = "flex";
    adminToken = sessionStorage.getItem("hutb_admin_token") || "";
    if (adminToken) {
        showAdminMain();
    } else {
        document.getElementById("admin-login").style.display = "block";
        document.getElementById("admin-main").style.display = "none";
    }
}

// 关闭管理面板并清理地址栏里的 mgr 入口参数
function closeAdminPanel() {
    document.getElementById("admin-panel").style.display = "none";
    try {
        var params = new URLSearchParams(window.location.search);
        params.delete("mgr");
        var qs = params.toString();
        window.history.replaceState({}, document.title,
            window.location.pathname + (qs ? "?" + qs : ""));
    } catch (e) { /* 忽略 */ }
}

// 校验管理口令：只比对摘要，口令本身不落盘；校验通过后派生出调用数据库管理函数的令牌
async function handleAdminLogin() {
    var val = document.getElementById("admin-password").value;
    var msg = document.getElementById("admin-login-msg");
    if (!ADMIN_PASSWORD_HASH) {
        msg.textContent = "未配置管理口令";
        msg.style.color = "#f56c6c";
        return;
    }
    if (!window.crypto || !window.crypto.subtle) {
        msg.textContent = "当前环境不支持安全校验，请用 https 地址打开";
        msg.style.color = "#f56c6c";
        return;
    }
    var hash = "";
    try {
        hash = await sha256Hex(SHA_SALT_PWD + val);
    } catch (e) { hash = ""; }
    if (hash !== ADMIN_PASSWORD_HASH) {
        msg.textContent = "口令不正确";
        msg.style.color = "#f56c6c";
        return;
    }
    msg.textContent = "";
    document.getElementById("admin-password").value = "";
    try {
        adminToken = await sha256Hex(SHA_SALT_TOKEN + val);
    } catch (e) { adminToken = ""; }
    if (!adminToken) {
        msg.textContent = "当前环境不支持安全校验，请用 https 地址打开";
        msg.style.color = "#f56c6c";
        return;
    }
    sessionStorage.setItem("hutb_admin_token", adminToken);
    showAdminMain();
}

function showAdminMain() {
    document.getElementById("admin-login").style.display = "none";
    document.getElementById("admin-main").style.display = "block";
    loadAdminSubmissions();
}

// 切换标签页：待审核投稿 / 评论管理
function switchAdminTab(tab) {
    var btnSubs = document.getElementById("admin-tab-subs");
    var btnRevs = document.getElementById("admin-tab-reviews");
    var subs = document.getElementById("admin-subs");
    var revs = document.getElementById("admin-reviews");
    if (tab === "subs") {
        btnSubs.classList.add("active");
        btnRevs.classList.remove("active");
        subs.style.display = "block";
        revs.style.display = "none";
        loadAdminSubmissions();
    } else {
        btnRevs.classList.add("active");
        btnSubs.classList.remove("active");
        revs.style.display = "block";
        subs.style.display = "none";
        loadAdminReviews();
    }
}

// ---------- 待审核投稿列表 ----------
async function loadAdminSubmissions() {
    var box = document.getElementById("admin-subs");
    box.innerHTML = '<p class="admin-empty">加载中…</p>';

    // 匿名已无权直接读取 submissions，改为调用带管理令牌的数据库函数
    var { data, error } = await cloud.database.rpc("admin_list_submissions", {
        p_token: adminToken
    });

    if (error) {
        box.innerHTML = '<p class="admin-empty">加载失败，请重试</p>';
        console.error(error);
        return;
    }

    var list = data || [];
    box.innerHTML = "";
    if (list.length === 0) {
        box.innerHTML = '<p class="admin-empty">🎉 暂无待审核投稿</p>';
        return;
    }

    list.forEach(function (sub) {
        var card = document.createElement("div");
        card.className = "admin-card";

        var time = sub.created_at ? new Date(sub.created_at).toLocaleString("zh-CN") : "";
        var catHtml = (sub.category || "").split(/[,，]/).map(function (s) { return s.trim(); })
            .filter(function (s) { return s.length > 0; })
            .map(function (cat) {
                var color = CATEGORY_COLORS[cat] || DEFAULT_COLOR;
                return '<span class="tag" style="background:' + color + '">' + escapeHtml(cat) + "</span>";
            }).join("");

        card.innerHTML =
            '<div class="admin-card-title">' + escapeHtml(sub.name) + catHtml + "</div>" +
            '<div class="admin-line">📍 大概位置：' + escapeHtml(sub.location_text || "未填写") + "</div>" +
            '<div class="admin-line">📝 介绍：' + escapeHtml(sub.desc_text || "未填写") + "</div>" +
            '<div class="admin-line admin-meta">👤 ' + escapeHtml(sub.nickname || "匿名") + " · " + time + "</div>" +
            '<div class="admin-card-actions">' +
                '<button class="btn-primary btn-sm btn-approve">✅ 通过并上线</button>' +
                '<button class="btn-danger btn-sm btn-reject">✖ 拒绝</button>' +
            "</div>";

        card.querySelector(".btn-approve").onclick = function () { openApprove(sub); };
        card.querySelector(".btn-reject").onclick = function () { rejectSubmission(sub, this); };
        box.appendChild(card);
    });
}

// 拒绝投稿
async function rejectSubmission(sub, btn) {
    if (btn) { btn.disabled = true; btn.textContent = "处理中…"; }

    // 匿名已无权直接更新 submissions，改为调用带管理令牌的数据库函数
    var { data, error } = await cloud.database.rpc("admin_reject_submission", {
        p_token: adminToken,
        p_id: sub.id
    });

    if (error || data !== true) {
        alert("拒绝失败，请重试");
        if (btn) { btn.disabled = false; btn.textContent = "✖ 拒绝"; }
        return;
    }

    loadAdminSubmissions();
}

// ---------- 通过并上线：地图选点定坐标 ----------
function openApprove(sub) {
    approveSub = sub;
    document.getElementById("approve-name").textContent = sub.name;
    document.getElementById("approve-lng").value = "";
    document.getElementById("approve-lat").value = "";
    var msg = document.getElementById("approve-msg");
    msg.textContent = "";
    var btn = document.getElementById("btn-approve-confirm");
    btn.disabled = false;
    btn.textContent = "确认上线";
    document.getElementById("approve-overlay").style.display = "flex";
    setTimeout(initApproveMap, 80);
}

function initApproveMap() {
    if (!approveMap) {
        approveMap = new BMapGL.Map("approve-map");
        approveMap.enableScrollWheelZoom(true);
        approveMap.addEventListener("click", function (e) {
            setApprovePoint(e.latlng.lng, e.latlng.lat);
        });
    }
    approveMap.centerAndZoom(new BMapGL.Point(CENTER.lng, CENTER.lat), 16);
    if (approveMarker) {
        approveMap.removeOverlay(approveMarker);
        approveMarker = null;
    }
}

// 设置选点位置（点地图时调用）
function setApprovePoint(lng, lat) {
    document.getElementById("approve-lng").value = Number(lng).toFixed(6);
    document.getElementById("approve-lat").value = Number(lat).toFixed(6);
    var pt = new BMapGL.Point(lng, lat);
    if (!approveMarker) {
        approveMarker = new BMapGL.Marker(pt);
        approveMap.addOverlay(approveMarker);
    } else {
        approveMarker.setPosition(pt);
    }
}

// 手动改经纬度输入框时同步地图标记
function syncApproveFromInputs() {
    var lng = parseFloat(document.getElementById("approve-lng").value);
    var lat = parseFloat(document.getElementById("approve-lat").value);
    if (isNaN(lng) || isNaN(lat)) return;
    if (lng < 100 || lng > 120 || lat < 20 || lat > 35) return; // 简单范围校验（长沙附近）
    if (!approveMap) return;
    setApprovePoint(lng, lat);
    approveMap.panTo(new BMapGL.Point(lng, lat));
}

function closeApprove() {
    document.getElementById("approve-overlay").style.display = "none";
    approveSub = null;
}

// 确认上线：写入 shops 表，并把投稿标记为已通过
async function confirmApprove() {
    if (!approveSub) return;
    var msg = document.getElementById("approve-msg");
    var lng = parseFloat(document.getElementById("approve-lng").value);
    var lat = parseFloat(document.getElementById("approve-lat").value);

    if (isNaN(lng) || isNaN(lat)) {
        msg.textContent = "请先点击地图选点，或填写经纬度";
        msg.style.color = "#f56c6c";
        return;
    }

    var btn = document.getElementById("btn-approve-confirm");
    btn.disabled = true;
    btn.textContent = "提交中…";

    // 匿名已无权直接写 shops / 改 submissions，改为调用带管理令牌的数据库函数：
    // 一次完成「写入店铺表 + 把投稿标记为已通过」，返回新店铺 id
    var { data: newShopId, error: rpcErr } = await cloud.database.rpc("admin_approve_submission", {
        p_token: adminToken,
        p_id: approveSub.id,
        p_lng: lng,
        p_lat: lat
    });

    if (rpcErr || newShopId === null || newShopId === undefined) {
        msg.textContent = "上线失败，请重试";
        msg.style.color = "#f56c6c";
        btn.disabled = false;
        btn.textContent = "确认上线";
        console.error(rpcErr);
        return;
    }

    closeApprove();
    await loadShops();
    loadAdminSubmissions();
}

// ---------- 评论管理 ----------
async function loadAdminReviews() {
    var box = document.getElementById("admin-reviews");
    box.innerHTML = '<p class="admin-empty">加载中…</p>';

    var { data, error } = await cloud.database
        .from("reviews")
        .select("*")
        .order("created_at", { ascending: false });

    if (error) {
        box.innerHTML = '<p class="admin-empty">加载失败，请重试</p>';
        return;
    }

    var list = data || [];
    box.innerHTML = "";
    if (list.length === 0) {
        box.innerHTML = '<p class="admin-empty">暂无校友评论</p>';
        return;
    }

    var shopName = {};
    allShops.forEach(function (s) { shopName[s.id] = s.name; });

    list.forEach(function (r) {
        var div = document.createElement("div");
        div.className = "admin-card";
        var time = r.created_at ? new Date(r.created_at).toLocaleString("zh-CN") : "";
        div.innerHTML =
            '<div class="admin-card-title">' + escapeHtml(shopName[r.shop_id] || ("店铺 #" + r.shop_id)) +
            ' <span class="review-star">★ ' + r.rating + "</span></div>" +
            '<div class="admin-line">' + escapeHtml(r.content || "") + "</div>" +
            '<div class="admin-line admin-meta">👤 ' + escapeHtml(r.nickname || "匿名") + " · " + time + "</div>" +
            '<div class="admin-card-actions">' +
                '<button class="btn-danger btn-sm btn-del-review">🗑 删除这条评论</button>' +
            "</div>";

        div.querySelector(".btn-del-review").onclick = function () { deleteReview(r, this); };
        box.appendChild(div);
    });
}

async function deleteReview(review, btn) {
    if (!window.confirm("确定删除这条评论吗？删除后无法恢复")) return;
    if (btn) { btn.disabled = true; btn.textContent = "删除中…"; }

    // 匿名已无权直接删除评论，改为调用带管理令牌的数据库函数
    var { data, error } = await cloud.database.rpc("admin_delete_review", {
        p_token: adminToken,
        p_id: review.id
    });

    if (error || data !== true) {
        alert("删除失败，请重试");
        if (btn) { btn.disabled = false; btn.textContent = "🗑 删除这条评论"; }
        return;
    }

    await loadReviewStats();
    buildShopList();
    loadAdminReviews();
}

// ============================================
// 事件绑定
// ============================================
function bindEvents() {
    // 打开上传弹窗
    document.getElementById("btn-add").onclick = function () {
        document.getElementById("modal-overlay").style.display = "flex";
    };

    // 打开抽签弹窗
    document.getElementById("btn-lottery").onclick = openLottery;
    // 关闭抽签弹窗
    document.getElementById("lottery-close").onclick = function () {
        stopLotterySpin();
        closeModal("lottery-overlay");
    };
    document.getElementById("lottery-overlay").onclick = function (e) {
        if (e.target === this) {
            stopLotterySpin();
            closeModal("lottery-overlay");
        }
    };
    // 开始抽签
    document.getElementById("btn-lottery-start").onclick = function () {
        startLotterySpin(3000);
    };
    // 好！接受结果
    document.getElementById("btn-lottery-ok").onclick = acceptLottery;
    // 换一家！
    document.getElementById("btn-lottery-again").onclick = function () {
        startLotterySpin(1800);
    };

    // 搜索框输入：实时过滤
    var searchInput = document.getElementById("search-input");
    searchInput.oninput = function () {
        searchKeyword = this.value.trim();
        buildShopList();
        renderMarkers();
    };

    // 折叠/展开侧栏（按钮同步切换箭头方向与位置）
    var toggleBtn = document.getElementById("toggle-sidebar");

    toggleBtn.onclick = function () {
        var collapsed = document.getElementById("sidebar").classList.contains("collapsed");
        setSidebarCollapsed(!collapsed);
        // 详情横条打开时，点击折叠/展开箭头顺手关掉详情，避免它挡住列表或地图
        var detailEl = document.getElementById("detail-overlay");
        if (detailEl && detailEl.style.display !== "none") {
            closeModal("detail-overlay");
        }
    };

    // 关闭上传弹窗
    document.getElementById("modal-close").onclick = function () {
        closeModal("modal-overlay");
    };

    // 关闭详情弹窗
    document.getElementById("detail-close").onclick = function () {
        closeModal("detail-overlay");
    };

    // 手机上展开 / 收起「写校友评价」
    var reviewToggleBtn = document.getElementById("review-toggle");
    if (reviewToggleBtn) {
        reviewToggleBtn.onclick = function () {
            var form = document.getElementById("review-form");
            var expanded = form.classList.toggle("expanded");
            this.setAttribute("aria-expanded", expanded ? "true" : "false");
        };
    }

    // 点击遮罩关闭
    document.getElementById("modal-overlay").onclick = function (e) {
        if (e.target === this) closeModal("modal-overlay");
    };
    document.getElementById("detail-overlay").onclick = function (e) {
        if (e.target === this) closeModal("detail-overlay");
    };

    // 提交投稿
    document.getElementById("btn-submit").onclick = submitShop;

    // 发表评价
    document.getElementById("btn-review").onclick = submitReview;

    // ===== 审核管理页事件 =====
    document.getElementById("admin-close").onclick = closeAdminPanel;
    document.getElementById("btn-admin-login").onclick = handleAdminLogin;
    document.getElementById("admin-password").onkeydown = function (e) {
        if (e.key === "Enter") handleAdminLogin();
    };
    document.getElementById("admin-tab-subs").onclick = function () { switchAdminTab("subs"); };
    document.getElementById("admin-tab-reviews").onclick = function () { switchAdminTab("reviews"); };
    document.getElementById("approve-close").onclick = closeApprove;
    document.getElementById("btn-approve-confirm").onclick = confirmApprove;
    document.getElementById("approve-lng").onchange = syncApproveFromInputs;
    document.getElementById("approve-lat").onchange = syncApproveFromInputs;
    document.getElementById("approve-overlay").onclick = function (e) {
        if (e.target === this) closeApprove();
    };
}

// ============================================
// 工具函数
// ============================================
function closeModal(id) {
    document.getElementById(id).style.display = "none";
    // 关闭详情弹窗时取消大头针高亮
    if (id === "detail-overlay" && selectedShopId != null) {
        selectedShopId = null;
        renderMarkers();
    }
}

function escapeHtml(str) {
    if (!str) return "";
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}
