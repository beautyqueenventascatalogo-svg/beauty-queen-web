(() => {
  const cfg = window.APP_CONFIG;
  if (!cfg || !cfg.SUPABASE_URL || cfg.SUPABASE_URL.includes("PEGA_AQUI")) {
    alert("⚠️ Configura SUPABASE_URL y SUPABASE_ANON_KEY en config.js antes de usar la app.");
  }

  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

  // Optimización de imágenes en navegador para ahorrar Storage y ancho de banda (Egress)
  const IMAGE_MAX_DIMENSION = 960;
  const IMAGE_JPEG_QUALITY = 0.78;

  const state = {
    categories: [],
    brands: [],
    products: [],
    sales: [],
    expenses: [],
    customers: [],
    analytics: [],
    cart: JSON.parse(localStorage.getItem("bq_cart_v1") || "[]"),
    saleDraftItems: [],
    selectedCategory: "all",
    selectedBrand: "all",
    selectedAvailability: "all",
    searchQuery: "",
    sortBy: "featured",
    adminUnlocked: sessionStorage.getItem("bq_admin_ok") === "1"
  };

  // ==================== UTILIDADES ====================
  const fmtCOP = (val) =>
    new Intl.NumberFormat(cfg.BRAND.locale, {
      style: "currency",
      currency: cfg.BRAND.currency,
      maximumFractionDigits: 0
    }).format(Number(val || 0));

  const normalizeKey = (str) =>
    String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .trim();

  const stripExtension = (filename) => filename.replace(/\.[^/.]+$/, "");

  const showToast = (msg) => {
    const container = document.getElementById("toastContainer");
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3600);
  };

  const saveCart = () => {
    localStorage.setItem("bq_cart_v1", JSON.stringify(state.cart));
    renderCart();
  };

  /**
   * Redimensiona y comprime una imagen en el navegador antes de subirla a Supabase Storage.
   * Si la compresión no reduce el tamaño (ej. un archivo ya muy liviano), conserva el original.
   */
  async function optimizeImageFile(file, maxDim = IMAGE_MAX_DIMENSION, quality = IMAGE_JPEG_QUALITY) {
    if (!file || !file.type.startsWith("image/")) return file;

    return new Promise((resolve) => {
      const img = new Image();
      const objectUrl = URL.createObjectURL(file);

      img.onload = () => {
        URL.revokeObjectURL(objectUrl);

        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        canvas.toBlob(
          (blob) => {
            if (!blob || blob.size >= file.size) {
              resolve(file);
              return;
            }
            const cleanBase = stripExtension(file.name).replace(/[^a-zA-Z0-9_-]+/g, "_");
            const optimizedFile = new File([blob], `${cleanBase}.jpg`, {
              type: "image/jpeg",
              lastModified: Date.now()
            });
            resolve(optimizedFile);
          },
          "image/jpeg",
          quality
        );
      };

      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        resolve(file);
      };

      img.src = objectUrl;
    });
  }

  // ==================== CARGA DE DATOS DESDE SUPABASE ====================
  async function loadPublicCatalog() {
    const [catRes, brandRes, prodRes] = await Promise.all([
      sb.from("categories").select("*").eq("is_active", true).order("sort_order", { ascending: true }),
      sb.from("brands").select("*").eq("is_active", true).order("name", { ascending: true }),
      sb.from("v_catalog_products").select("*").order("is_featured", { ascending: false }).order("name", { ascending: true })
    ]);

    if (catRes.error) console.error(catRes.error);
    if (brandRes.error) console.error(brandRes.error);
    if (prodRes.error) console.error(prodRes.error);

    state.categories = catRes.data || [];
    state.brands = brandRes.data || [];
    state.products = prodRes.data || [];

    document.getElementById("statTotalProducts").textContent = state.products.length;
    const uniqueBrandNames = new Set(state.brands.map((b) => b.name));
    document.getElementById("statTotalBrands").textContent = uniqueBrandNames.size;

    renderCategoryTabs();
    renderBrandFilters();
    renderProductsGrid();
  }

  async function loadAdminData() {
    await loadPublicCatalog();
    const [salesRes, expRes, custRes, anaRes, finRes] = await Promise.all([
      sb.from("sales").select("*").order("created_at", { ascending: false }).limit(100),
      sb.from("expenses").select("*").order("expense_date", { ascending: false }).limit(100),
      sb.from("customers").select("*").order("created_at", { ascending: false }).limit(200),
      sb.from("v_product_analytics").select("*").order("units_sold", { ascending: false }),
      sb.from("v_financial_summary").select("*").single()
    ]);

    state.sales = salesRes.data || [];
    state.expenses = expRes.data || [];
    state.customers = custRes.data || [];
    state.analytics = anaRes.data || [];

    if (finRes.data) {
      document.getElementById("kpiVentasBrutas").textContent = fmtCOP(finRes.data.ventas_brutas);
      document.getElementById("kpiRecaudado").textContent = fmtCOP(finRes.data.total_recaudado);
      document.getElementById("kpiPorCobrar").textContent = fmtCOP(finRes.data.cartera_por_cobrar);
      document.getElementById("kpiGastos").textContent = fmtCOP(finRes.data.total_gastos);
      document.getElementById("kpiBalanceNeto").textContent = fmtCOP(finRes.data.balance_neto_caja);
    }

    populateAdminSelects();
    renderAdminProducts();
    renderRecentSales();
    renderCreditsTable();
    renderExpensesTable();
    renderCustomersTable();
    renderAnalyticsTable();
  }

  // ==================== FILTROS EN CASCADA (CATEGORÍA -> MARCA -> PRODUCTO) ====================
  function renderCategoryTabs() {
    const container = document.getElementById("categoryTabs");
    container.innerHTML = `<button class="cat-tab ${state.selectedCategory === "all" ? "active" : ""}" data-category="all">✨ Todas las categorías</button>`;

    state.categories.forEach((cat) => {
      const btn = document.createElement("button");
      btn.className = `cat-tab ${state.selectedCategory === cat.id ? "active" : ""}`;
      btn.dataset.category = cat.id;
      btn.textContent = cat.name;
      container.appendChild(btn);
    });

    container.querySelectorAll(".cat-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedCategory = btn.dataset.category;
        state.selectedBrand = "all";
        renderCategoryTabs();
        renderBrandFilters();
        renderProductsGrid();
      });
    });
  }

  function getFilteredBrandsForCurrentCategory() {
    if (state.selectedCategory === "all") {
      const map = new Map();
      state.brands.forEach((b) => {
        if (!map.has(b.name)) map.set(b.name, b.name);
      });
      return Array.from(map.values()).sort((a, b) => a.localeCompare(b));
    }
    return state.brands
      .filter((b) => b.category_id === state.selectedCategory)
      .map((b) => b.name)
      .sort((a, b) => a.localeCompare(b));
  }

  function renderBrandFilters() {
    const brandSelect = document.getElementById("brandFilter");
    const pillsRow = document.getElementById("brandPillsRow");
    const availableBrands = getFilteredBrandsForCurrentCategory();

    brandSelect.innerHTML = `<option value="all">Todas las marcas (${availableBrands.length})</option>`;
    availableBrands.forEach((bName) => {
      const opt = document.createElement("option");
      opt.value = bName;
      opt.textContent = bName;
      if (state.selectedBrand === bName) opt.selected = true;
      brandSelect.appendChild(opt);
    });

    pillsRow.innerHTML = "";
    availableBrands.forEach((bName) => {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = `brand-pill ${state.selectedBrand === bName ? "active" : ""}`;
      pill.textContent = bName;
      pill.addEventListener("click", () => {
        state.selectedBrand = state.selectedBrand === bName ? "all" : bName;
        renderBrandFilters();
        renderProductsGrid();
      });
      pillsRow.appendChild(pill);
    });
  }

  function renderProductsGrid() {
    const grid = document.getElementById("productsGrid");
    const q = normalizeKey(state.searchQuery);

    let list = state.products.filter((p) => {
      if (state.selectedCategory !== "all" && p.category_id !== state.selectedCategory) return false;
      if (state.selectedBrand !== "all" && p.brand_name !== state.selectedBrand) return false;
      if (state.selectedAvailability !== "all" && p.availability !== state.selectedAvailability) return false;
      if (q) {
        const haystack = normalizeKey(`${p.name} ${p.brand_name} ${p.category_name} ${p.description || ""}`);
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    if (state.sortBy === "name_asc") list.sort((a, b) => a.name.localeCompare(b.name));
    if (state.sortBy === "price_asc") list.sort((a, b) => Number(a.sale_price) - Number(b.sale_price));
    if (state.sortBy === "price_desc") list.sort((a, b) => Number(b.sale_price) - Number(a.sale_price));

    document.getElementById("resultsCounter").textContent = `Mostrando ${list.length} producto(s)`;

    if (list.length === 0) {
      grid.innerHTML = `
        <div class="panel-card" style="grid-column: 1 / -1; text-align:center;">
          <h4>No encontramos productos con esos filtros 💕</h4>
          <p class="muted">Prueba limpiando los filtros o pídelo por encargo si es de alguna de nuestras marcas.</p>
          <button class="btn btn-primary" onclick="document.getElementById('encargoModal').classList.remove('hidden')">💌 Solicitar por Encargo</button>
        </div>
      `;
      return;
    }

    grid.innerHTML = list
      .map((p) => {
        const badgeLabel =
          p.availability === "disponible"
            ? `Disponible (${p.stock})`
            : p.availability === "por_encargo"
            ? "Por encargo (3-5d)"
            : "Agotado";
        const canAdd = p.availability !== "agotado";
        return `
          <article class="product-card">
            <div class="product-img-wrap">
              <span class="status-badge status-${p.availability}">${badgeLabel}</span>
              ${
                p.image_url
                  ? `<img src="${p.image_url}" alt="${p.name}" loading="lazy" />`
                  : `<div class="product-placeholder">✨ ${p.brand_name}<br/>${p.name}</div>`
              }
            </div>
            <div class="product-body">
              <div class="product-meta-tags">
                <span>${p.category_name}</span>
                <span>${p.brand_name}</span>
              </div>
              <h3 class="product-title">${p.name}</h3>
              <p class="product-desc">${p.description || "Producto original · Asesoría personalizada"}</p>
              <div class="product-footer">
                <span class="product-price">${fmtCOP(p.sale_price)}</span>
                <button class="btn btn-primary btn-sm" ${canAdd ? "" : "disabled"} data-add-cart="${p.id}">
                  ${canAdd ? "+ Agregar" : "Agotado"}
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join("");

    grid.querySelectorAll("[data-add-cart]").forEach((btn) => {
      btn.addEventListener("click", () => addToCart(btn.dataset.addCart));
    });
  }

  // ==================== CARRITO Y WHATSAPP ====================
  function addToCart(productId) {
    const prod = state.products.find((p) => p.id === productId);
    if (!prod) return;
    const existing = state.cart.find((item) => item.id === productId);
    if (existing) {
      if (prod.availability === "disponible" && existing.qty >= prod.stock) {
        showToast(`Solo hay ${prod.stock} unidades disponibles de ${prod.name}`);
        return;
      }
      existing.qty += 1;
    } else {
      state.cart.push({
        id: prod.id,
        name: prod.name,
        brand: prod.brand_name,
        category: prod.category_name,
        price: Number(prod.sale_price),
        availability: prod.availability,
        qty: 1
      });
    }
    saveCart();
    showToast(`Agregado: ${prod.name} 🛍️`);
  }

  function renderCart() {
    const totalUnits = state.cart.reduce((acc, i) => acc + i.qty, 0);
    const subtotal = state.cart.reduce((acc, i) => acc + i.price * i.qty, 0);
    document.getElementById("cartCount").textContent = totalUnits;
    document.getElementById("cartSubtotal").textContent = fmtCOP(subtotal);

    const paymentMode = document.getElementById("checkoutPaymentMode").value;
    const separeRow = document.getElementById("cartSepareRow");
    if (paymentMode === "plan_separe") {
      separeRow.classList.remove("hidden");
      document.getElementById("cartSepareAmount").textContent = fmtCOP(Math.round(subtotal * 0.1));
    } else {
      separeRow.classList.add("hidden");
    }

    const progressBox = document.getElementById("shippingProgressBox");
    const threshold = cfg.BRAND.freeShippingThreshold;
    if (subtotal >= threshold && paymentMode === "contado") {
      progressBox.innerHTML = `🎉 ¡Felicidades! Tu pedido califica para <strong>envío GRATIS</strong> en Medellín y Valle de Aburrá (pago de contado).`;
    } else {
      const diff = Math.max(0, threshold - subtotal);
      progressBox.innerHTML = `🚚 Agrega <strong>${fmtCOP(diff)}</strong> más de contado para obtener <strong>envío gratis</strong> en Medellín y Valle de Aburrá.`;
    }

    const container = document.getElementById("cartItemsContainer");
    if (state.cart.length === 0) {
      container.innerHTML = `<p class="muted" style="text-align:center;padding:24px 0;">Tu carrito está vacío. ¡Explora nuestras marcas y arma tu rutina! 💖</p>`;
      return;
    }

    container.innerHTML = state.cart
      .map(
        (item, idx) => `
        <div class="cart-item">
          <div>
            <strong>${item.name}</strong>
            <div style="font-size:0.76rem;color:#765967;">${item.brand} · ${fmtCOP(item.price)} c/u</div>
          </div>
          <div class="cart-qty-controls">
            <button type="button" data-cart-dec="${idx}">-</button>
            <span>${item.qty}</span>
            <button type="button" data-cart-inc="${idx}">+</button>
          </div>
        </div>
      `
      )
      .join("");

    container.querySelectorAll("[data-cart-dec]").forEach((b) =>
      b.addEventListener("click", () => {
        const idx = Number(b.dataset.cartDec);
        state.cart[idx].qty -= 1;
        if (state.cart[idx].qty <= 0) state.cart.splice(idx, 1);
        saveCart();
      })
    );
    container.querySelectorAll("[data-cart-inc]").forEach((b) =>
      b.addEventListener("click", () => {
        const idx = Number(b.dataset.cartInc);
        state.cart[idx].qty += 1;
        saveCart();
      })
    );
  }

  function sendWhatsAppOrder() {
    if (state.cart.length === 0) {
      showToast("Agrega al menos un producto al carrito");
      return;
    }
    const name = document.getElementById("checkoutName").value.trim();
    if (!name) {
      showToast("Por favor escribe tu nombre para enviar el pedido");
      return;
    }
    const city = document.getElementById("checkoutCity").value.trim() || "Medellín";
    const address = document.getElementById("checkoutAddress").value.trim();
    const payMode = document.getElementById("checkoutPaymentMode").value;
    const payMethod = document.getElementById("checkoutPaymentMethod").value;
    const notes = document.getElementById("checkoutNotes").value.trim();

    const subtotal = state.cart.reduce((acc, i) => acc + i.price * i.qty, 0);
    const lines = state.cart.map(
      (i) => `• ${i.qty}x ${i.name} (${i.brand}) - ${fmtCOP(i.price * i.qty)}${i.availability === "por_encargo" ? " [Por encargo]" : ""}`
    );

    const msg = [
      `¡Hola *Beauty Queen*! 💖 Quiero realizar el siguiente pedido:`,
      ``,
      `*Cliente:* ${name}`,
      `*Ciudad:* ${city}`,
      address ? `*Dirección:* ${address}` : null,
      `*Modalidad:* ${payMode === "plan_separe" ? `Plan Separe (Abono 10%: ${fmtCOP(Math.round(subtotal * 0.1))})` : "Contado"}`,
      `*Medio de pago:* ${payMethod}`,
      ``,
      `*Productos:*`,
      ...lines,
      ``,
      `*Subtotal:* ${fmtCOP(subtotal)}`,
      notes ? `*Notas:* ${notes}` : null
    ]
      .filter(Boolean)
      .join("\n");

    const url = `https://wa.me/${cfg.BRAND.whatsappNumber}?text=${encodeURIComponent(msg)}`;
    window.open(url, "_blank", "noopener");
  }

  // ==================== CARGA MASIVA EXCEL + IMÁGENES ====================
  function downloadExcelTemplate() {
    const sampleRows = [
      {
        categoria: "Maquillaje",
        marca: "ATENEA",
        nombre: "Rubor Liquido Atenea",
        precio_venta: 28000,
        costo: 18000,
        stock: 6,
        disponibilidad: "disponible",
        descripcion: "Tono durazno natural de alta pigmentación",
        imagen: ""
      },
      {
        categoria: "Skincare",
        marca: "BIOAQUA",
        nombre: "Serum Acido Hialuronico Bioaqua",
        precio_venta: 18000,
        costo: 10000,
        stock: 10,
        disponibilidad: "disponible",
        descripcion: "Hidratación profunda para todo tipo de piel",
        imagen: ""
      },
      {
        categoria: "Capilar",
        marca: "MILAGROS",
        nombre: "Shampoo Magia Capilar Milagros",
        precio_venta: 35000,
        costo: 23000,
        stock: 0,
        disponibilidad: "por_encargo",
        descripcion: "Fortalecimiento y crecimiento capilar",
        imagen: ""
      }
    ];
    const ws = XLSX.utils.json_to_sheet(sampleRows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Catalogo_BeautyQueen");
    XLSX.writeFile(wb, "Plantilla_Productos_BeautyQueen.xlsx");
  }

  async function handleExcelUpload(file) {
    const logEl = document.getElementById("excelImportLog");
    logEl.innerHTML = "⏳ Leyendo archivo Excel y sincronizando categorías, marcas y productos...";

    const buffer = await file.arrayBuffer();
    const wb = XLSX.read(buffer, { type: "array" });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });

    if (!rows.length) {
      logEl.innerHTML = "⚠️ El archivo está vacío.";
      return;
    }

    let created = 0;
    let updated = 0;
    let errors = 0;
    const details = [];

    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx];
      const catName = String(r.categoria || r.Categoria || r.CATEGORIA || "").trim();
      const brandName = String(r.marca || r.Marca || r.MARCA || "GENERAL").trim().toUpperCase();
      const prodName = String(r.nombre || r.Nombre || r.PRODUCTO || r.producto || "").trim();
      const salePrice = Number(r.precio_venta || r.precio || r.Precio || 0);
      const costPrice = Number(r.costo || r.Costo || 0);
      const stock = Math.max(0, parseInt(r.stock || r.Stock || 0, 10) || 0);
      const rawAvail = normalizeKey(r.disponibilidad || r.estado || "disponible");
      const availability = rawAvail.includes("encargo")
        ? "por_encargo"
        : rawAvail.includes("agotado")
        ? "agotado"
        : "disponible";
      const description = String(r.descripcion || r.Descripcion || "").trim();
      const imageUrl = String(r.imagen || r.imagen_url || "").trim();

      if (!catName || !prodName) {
        errors++;
        details.push(`Fila ${idx + 2}: omitida (falta categoría o nombre).`);
        continue;
      }

      try {
        const catSlug = normalizeKey(catName);
        let cat = state.categories.find((c) => normalizeKey(c.name) === catSlug);
        if (!cat) {
          const { data: newCat, error: catErr } = await sb
            .from("categories")
            .upsert({ name: catName, slug: catSlug }, { onConflict: "slug" })
            .select()
            .single();
          if (catErr) throw catErr;
          cat = newCat;
          state.categories.push(cat);
        }

        const brandSlug = normalizeKey(brandName);
        let brand = state.brands.find((b) => b.category_id === cat.id && normalizeKey(b.name) === brandSlug);
        if (!brand) {
          const { data: newBrand, error: brErr } = await sb
            .from("brands")
            .upsert({ category_id: cat.id, name: brandName, slug: brandSlug }, { onConflict: "category_id,slug" })
            .select()
            .single();
          if (brErr) throw brErr;
          brand = newBrand;
          state.brands.push(brand);
        }

        const normProd = normalizeKey(prodName);
        const { data: existingProd } = await sb
          .from("products")
          .select("id, image_url")
          .eq("category_id", cat.id)
          .eq("brand_id", brand.id)
          .eq("normalized_name", normProd)
          .maybeSingle();

        const payload = {
          name: prodName,
          category_id: cat.id,
          brand_id: brand.id,
          sale_price: salePrice,
          cost_price: costPrice,
          stock,
          availability,
          description: description || null,
          is_archived: false
        };
        if (imageUrl) payload.image_url = imageUrl;

        if (existingProd) {
          const { error: updErr } = await sb.from("products").update(payload).eq("id", existingProd.id);
          if (updErr) throw updErr;
          updated++;
        } else {
          const { error: insErr } = await sb.from("products").insert(payload);
          if (insErr) throw insErr;
          created++;
        }
      } catch (err) {
        errors++;
        details.push(`Fila ${idx + 2} (${prodName}): ${err.message}`);
      }
    }

    await loadAdminData();
    logEl.innerHTML = `
      <strong>✅ Importación finalizada:</strong> ${created} creados · ${updated} actualizados · ${errors} con error.<br/>
      ${details.length ? `<div style="margin-top:6px;color:#b91c1c;">${details.join("<br/>")}</div>` : ""}
    `;
    showToast(`Excel procesado: ${created} nuevos, ${updated} actualizados`);
  }

  async function handleBulkImagesUpload(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const logEl = document.getElementById("imagesImportLog");
    logEl.innerHTML = `⏳ Optimizando y comparando ${files.length} imágenes con los productos...`;

    const { data: allProds } = await sb
      .from("products")
      .select("id, name, normalized_name")
      .eq("is_archived", false);

    const productMap = new Map();
    (allProds || []).forEach((p) => {
      if (!productMap.has(p.normalized_name)) productMap.set(p.normalized_name, []);
      productMap.get(p.normalized_name).push(p);
    });

    let matched = 0;
    let rawBytesTotal = 0;
    let optBytesTotal = 0;
    const unmatchedFiles = [];

    for (const file of files) {
      const baseName = stripExtension(file.name);
      const key = normalizeKey(baseName);
      const targets = productMap.get(key);

      if (!targets || targets.length === 0) {
        unmatchedFiles.push(file.name);
        continue;
      }

      rawBytesTotal += file.size;
      const optimizedFile = await optimizeImageFile(file);
      optBytesTotal += optimizedFile.size;

      const ext = optimizedFile.name.split(".").pop().toLowerCase() || "jpg";
      const storagePath = `catalog/${key}-${Date.now()}.${ext}`;

      const { error: upErr } = await sb.storage
        .from(cfg.STORAGE_BUCKET)
        .upload(storagePath, optimizedFile, { upsert: true, contentType: optimizedFile.type });

      if (upErr) {
        unmatchedFiles.push(`${file.name} (error subida: ${upErr.message})`);
        continue;
      }

      const { data: pub } = sb.storage.from(cfg.STORAGE_BUCKET).getPublicUrl(storagePath);
      const publicUrl = pub.publicUrl;

      for (const prod of targets) {
        await sb.from("products").update({ image_url: publicUrl, image_path: storagePath }).eq("id", prod.id);
        matched++;
      }
    }

    const savedKB = Math.max(0, Math.round((rawBytesTotal - optBytesTotal) / 1024));
    await loadAdminData();
    logEl.innerHTML = `
      <strong>📸 Resultado de imágenes:</strong> ${matched} producto(s) vinculados · Ahorro estimado: <strong>${savedKB} KB</strong>.<br/>
      ${
        unmatchedFiles.length
          ? `<div style="margin-top:6px;color:#92400e;"><strong>Sin coincidencia exacta (${unmatchedFiles.length}):</strong> ${unmatchedFiles.join(", ")}</div>`
          : `<div style="margin-top:6px;color:#166534;">¡Todas las imágenes coincidieron con un producto!</div>`
      }
    `;
    showToast(`${matched} imágenes optimizadas y vinculadas`);
  }

  // ==================== ADMINISTRACIÓN: TABLAS Y ACCIONES ====================
  function populateAdminSelects() {
    const catSelects = ["adminFilterCategory", "prodCategory", "newBrandCategory"];
    catSelects.forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      const isFilter = id === "adminFilterCategory";
      el.innerHTML = isFilter ? `<option value="all">Todas las categorías</option>` : "";
      state.categories.forEach((c) => {
        el.innerHTML += `<option value="${c.id}">${c.name}</option>`;
      });
    });

    updateModalBrandSelect();

    const adminBrandFilter = document.getElementById("adminFilterBrand");
    const uniqueBrands = Array.from(new Set(state.brands.map((b) => b.name))).sort();
    adminBrandFilter.innerHTML = `<option value="all">Todas las marcas</option>`;
    uniqueBrands.forEach((b) => {
      adminBrandFilter.innerHTML += `<option value="${b}">${b}</option>`;
    });

    const saleSelect = document.getElementById("saleProductSelect");
    saleSelect.innerHTML = state.products
      .map(
        (p) =>
          `<option value="${p.id}">${p.name} (${p.brand_name}) · ${fmtCOP(p.sale_price)} [${
            p.availability === "disponible" ? `Stock: ${p.stock}` : p.availability
          }]</option>`
      )
      .join("");
  }

  function updateModalBrandSelect(selectedBrandId = null) {
    const catId = document.getElementById("prodCategory").value;
    const brandSel = document.getElementById("prodBrand");
    const filtered = state.brands.filter((b) => b.category_id === catId);
    brandSel.innerHTML = filtered.map((b) => `<option value="${b.id}">${b.name}</option>`).join("");
    if (selectedBrandId) brandSel.value = selectedBrandId;
  }

  function renderAdminProducts() {
    const q = normalizeKey(document.getElementById("adminSearchProduct").value);
    const cat = document.getElementById("adminFilterCategory").value;
    const br = document.getElementById("adminFilterBrand").value;

    const list = state.products.filter((p) => {
      if (cat !== "all" && p.category_id !== cat) return false;
      if (br !== "all" && p.brand_name !== br) return false;
      if (q && !normalizeKey(`${p.name} ${p.brand_name} ${p.sku || ""}`).includes(q)) return false;
      return true;
    });

    const tbody = document.getElementById("adminProductsBody");
    tbody.innerHTML = list
      .map(
        (p) => `
        <tr>
          <td>${p.image_url ? `<img src="${p.image_url}" class="thumb-sm" />` : "—"}</td>
          <td><strong>${p.name}</strong></td>
          <td>${p.category_name}</td>
          <td>${p.brand_name}</td>
          <td>${fmtCOP(p.cost_price)}</td>
          <td><strong>${fmtCOP(p.sale_price)}</strong></td>
          <td>${p.stock}</td>
          <td>${p.availability}</td>
          <td>
            <button class="btn btn-soft btn-sm" data-edit-prod="${p.id}">Editar</button>
            <button class="btn btn-sm" style="background:#fee2e2;color:#991b1b;" data-del-prod="${p.id}">Archivar</button>
          </td>
        </tr>
      `
      )
      .join("");

    tbody.querySelectorAll("[data-edit-prod]").forEach((btn) =>
      btn.addEventListener("click", () => openEditProductModal(btn.dataset.editProd))
    );
    tbody.querySelectorAll("[data-del-prod]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        if (!confirm("¿Archivar este producto del catálogo?")) return;
        await sb.from("products").update({ is_archived: true }).eq("id", btn.dataset.delProd);
        showToast("Producto archivado");
        loadAdminData();
      })
    );
  }

  function openEditProductModal(productId = null) {
    const form = document.getElementById("productForm");
    form.reset();
    document.getElementById("prodId").value = "";
    if (!productId) {
      document.getElementById("productModalTitle").textContent = "Nuevo Producto";
      updateModalBrandSelect();
    } else {
      const p = state.products.find((item) => item.id === productId);
      if (!p) return;
      document.getElementById("productModalTitle").textContent = "Editar Producto";
      document.getElementById("prodId").value = p.id;
      document.getElementById("prodName").value = p.name;
      document.getElementById("prodCategory").value = p.category_id;
      updateModalBrandSelect(p.brand_id);
      document.getElementById("prodCost").value = p.cost_price;
      document.getElementById("prodPrice").value = p.sale_price;
      document.getElementById("prodStock").value = p.stock;
      document.getElementById("prodAvailability").value = p.availability;
      document.getElementById("prodDescription").value = p.description || "";
      document.getElementById("prodImageUrl").value = p.image_url || "";
      document.getElementById("prodFeatured").checked = Boolean(p.is_featured);
    }
    document.getElementById("productModal").classList.remove("hidden");
  }

  async function saveProductForm(e) {
    e.preventDefault();
    const id = document.getElementById("prodId").value;
    let imageUrl = document.getElementById("prodImageUrl").value.trim();
    const rawFile = document.getElementById("prodImageFile").files[0];

    if (rawFile) {
      const file = await optimizeImageFile(rawFile);
      const ext = file.name.split(".").pop();
      const path = `catalog/${normalizeKey(document.getElementById("prodName").value)}-${Date.now()}.${ext}`;
      const { error: upErr } = await sb.storage.from(cfg.STORAGE_BUCKET).upload(path, file, { upsert: true, contentType: file.type });
      if (upErr) {
        showToast("Error subiendo imagen: " + upErr.message);
        return;
      }
      const { data: pub } = sb.storage.from(cfg.STORAGE_BUCKET).getPublicUrl(path);
      imageUrl = pub.publicUrl;
    }

    const payload = {
      name: document.getElementById("prodName").value.trim(),
      category_id: document.getElementById("prodCategory").value,
      brand_id: document.getElementById("prodBrand").value,
      cost_price: Number(document.getElementById("prodCost").value || 0),
      sale_price: Number(document.getElementById("prodPrice").value || 0),
      stock: parseInt(document.getElementById("prodStock").value || 0, 10),
      availability: document.getElementById("prodAvailability").value,
      description: document.getElementById("prodDescription").value.trim() || null,
      image_url: imageUrl || null,
      is_featured: document.getElementById("prodFeatured").checked
    };

    const { error } = id
      ? await sb.from("products").update(payload).eq("id", id)
      : await sb.from("products").insert(payload);

    if (error) {
      showToast("Error guardando producto: " + error.message);
      return;
    }

    document.getElementById("productModal").classList.add("hidden");
    showToast("Producto guardado correctamente ✅");
    loadAdminData();
  }

  // ==================== VENTAS, CRÉDITOS Y GASTOS ====================
  function renderSaleDraft() {
    const tbody = document.getElementById("saleItemsBody");
    let subtotal = 0;
    tbody.innerHTML = state.saleDraftItems
      .map((item, idx) => {
        const line = item.unit_price * item.quantity;
        subtotal += line;
        return `
          <tr>
            <td>${item.product_name}</td>
            <td>${item.quantity}</td>
            <td>${fmtCOP(item.unit_price)}</td>
            <td>${fmtCOP(line)}</td>
            <td><button type="button" class="btn btn-sm" data-rm-draft="${idx}">✕</button></td>
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll("[data-rm-draft]").forEach((btn) =>
      btn.addEventListener("click", () => {
        state.saleDraftItems.splice(Number(btn.dataset.rmDraft), 1);
        renderSaleDraft();
      })
    );

    const shipping = Number(document.getElementById("saleShippingCost").value || 0);
    const discount = Number(document.getElementById("saleDiscountAmount").value || 0);
    const total = Math.max(0, subtotal + shipping - discount);
    document.getElementById("saleSubtotalDisplay").textContent = fmtCOP(subtotal);
    document.getElementById("saleTotalDisplay").textContent = fmtCOP(total);

    if (document.getElementById("salePaymentMode").value === "plan_separe") {
      document.getElementById("saleInitialPaid").value = Math.round(total * 0.1);
    }
  }

  async function submitSaleForm(e) {
    e.preventDefault();
    if (state.saleDraftItems.length === 0) {
      showToast("Agrega al menos un producto a la venta");
      return;
    }

    const { error } = await sb.rpc("create_sale_with_stock", {
      p_customer_name: document.getElementById("saleCustomerName").value.trim(),
      p_customer_phone: document.getElementById("saleCustomerPhone").value.trim() || null,
      p_customer_city: document.getElementById("saleCustomerCity").value.trim() || "Medellín",
      p_customer_address: document.getElementById("saleCustomerAddress").value.trim() || null,
      p_channel: document.getElementById("saleChannel").value,
      p_payment_mode: document.getElementById("salePaymentMode").value,
      p_payment_method: document.getElementById("salePaymentMethod").value,
      p_delivery_mode: document.getElementById("saleDeliveryMode").value,
      p_shipping_cost: Number(document.getElementById("saleShippingCost").value || 0),
      p_discount_amount: Number(document.getElementById("saleDiscountAmount").value || 0),
      p_initial_paid: Number(document.getElementById("saleInitialPaid").value || 0),
      p_notes: document.getElementById("saleNotes").value.trim() || null,
      p_items: state.saleDraftItems
    });

    if (error) {
      showToast("Error registrando venta: " + error.message);
      return;
    }

    state.saleDraftItems = [];
    document.getElementById("saleForm").reset();
    renderSaleDraft();
    showToast("Venta registrada y stock actualizado ✅");
    loadAdminData();
  }

  function renderRecentSales() {
    document.getElementById("recentSalesBody").innerHTML = state.sales
      .map(
        (s) => `
        <tr>
          <td>#${s.invoice_number}</td>
          <td>${new Date(s.created_at).toLocaleDateString("es-CO")}</td>
          <td>${s.customer_name}</td>
          <td>${s.payment_mode}</td>
          <td>${fmtCOP(s.total_amount)}</td>
          <td>${fmtCOP(s.paid_amount)}</td>
          <td>${fmtCOP(s.balance_due)}</td>
          <td>${s.status}</td>
        </tr>
      `
      )
      .join("");
  }

  function renderCreditsTable() {
    const active = state.sales.filter((s) => Number(s.balance_due) > 0 && s.status !== "anulada");
    const tbody = document.getElementById("creditsBody");
    tbody.innerHTML = active
      .map(
        (s) => `
        <tr>
          <td>#${s.invoice_number}</td>
          <td>${s.customer_name}</td>
          <td>${s.customer_phone || "—"}</td>
          <td>${s.payment_mode === "plan_separe" ? "💖 Plan Separe" : "Crédito"}</td>
          <td>${fmtCOP(s.total_amount)}</td>
          <td>${fmtCOP(s.paid_amount)}</td>
          <td><strong>${fmtCOP(s.balance_due)}</strong></td>
          <td><button class="btn btn-primary btn-sm" data-pay-sale="${s.id}" data-max-due="${s.balance_due}">+ Abonar</button></td>
        </tr>
      `
      )
      .join("");

    tbody.querySelectorAll("[data-pay-sale]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const raw = prompt(`Monto del abono (Saldo pendiente: ${fmtCOP(btn.dataset.maxDue)}):`);
        const amount = Number(raw);
        if (!amount || amount <= 0) return;
        const { error } = await sb.rpc("register_sale_payment", {
          p_sale_id: btn.dataset.paySale,
          p_amount: amount,
          p_payment_method: "nequi",
          p_notes: "Abono desde panel"
        });
        if (error) {
          showToast(error.message);
          return;
        }
        showToast("Abono registrado correctamente 💖");
        loadAdminData();
      })
    );
  }

  function renderExpensesTable() {
    document.getElementById("expensesBody").innerHTML = state.expenses
      .map(
        (e) => `
        <tr>
          <td>${e.expense_date}</td>
          <td>${e.category}</td>
          <td>${e.description}</td>
          <td>${e.payment_method}</td>
          <td><strong>${fmtCOP(e.amount)}</strong></td>
        </tr>
      `
      )
      .join("");
  }

  function renderCustomersTable() {
    document.getElementById("customersBody").innerHTML = state.customers
      .map(
        (c) => `
        <tr>
          <td><strong>${c.full_name}</strong></td>
          <td>${c.phone || "—"}</td>
          <td>${c.city || "—"}</td>
          <td>${c.address || "—"}</td>
          <td>${new Date(c.created_at).toLocaleDateString("es-CO")}</td>
        </tr>
      `
      )
      .join("");
  }

  function renderAnalyticsTable() {
    document.getElementById("analyticsBody").innerHTML = state.analytics
      .map(
        (a) => `
        <tr>
          <td><strong>${a.product_name}</strong></td>
          <td>${a.category_name || "—"}</td>
          <td>${a.brand_name || "—"}</td>
          <td>${a.current_stock}</td>
          <td>${a.units_sold}</td>
          <td>${fmtCOP(a.gross_revenue)}</td>
          <td><strong>${fmtCOP(a.gross_profit)}</strong></td>
        </tr>
      `
      )
      .join("");
  }

  // ==================== EVENTOS UI ====================
  function bindEvents() {
    document.getElementById("searchInput").addEventListener("input", (e) => {
      state.searchQuery = e.target.value;
      renderProductsGrid();
    });
    document.getElementById("brandFilter").addEventListener("change", (e) => {
      state.selectedBrand = e.target.value;
      renderBrandFilters();
      renderProductsGrid();
    });
    document.getElementById("availabilityFilter").addEventListener("change", (e) => {
      state.selectedAvailability = e.target.value;
      renderProductsGrid();
    });
    document.getElementById("sortFilter").addEventListener("change", (e) => {
      state.sortBy = e.target.value;
      renderProductsGrid();
    });
    document.getElementById("btnClearFilters").addEventListener("click", () => {
      state.selectedCategory = "all";
      state.selectedBrand = "all";
      state.selectedAvailability = "all";
      state.searchQuery = "";
      document.getElementById("searchInput").value = "";
      document.getElementById("availabilityFilter").value = "all";
      renderCategoryTabs();
      renderBrandFilters();
      renderProductsGrid();
    });

    // Carrito
    document.getElementById("btnOpenCart").addEventListener("click", () => {
      renderCart();
      document.getElementById("cartDrawerBackdrop").classList.remove("hidden");
    });
    document.getElementById("btnCloseCart").addEventListener("click", () => {
      document.getElementById("cartDrawerBackdrop").classList.add("hidden");
    });
    document.getElementById("checkoutPaymentMode").addEventListener("change", renderCart);
    document.getElementById("btnSendWhatsAppOrder").addEventListener("click", sendWhatsAppOrder);

    // Modales info y encargo
    document.getElementById("btnOpenInfo").addEventListener("click", () => {
      document.getElementById("infoModal").classList.remove("hidden");
    });
    document.getElementById("btnOpenEncargo").addEventListener("click", () => {
      document.getElementById("encargoModal").classList.remove("hidden");
    });
    document.getElementById("btnCardEncargo").addEventListener("click", () => {
      document.getElementById("encargoModal").classList.remove("hidden");
    });

    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.getElementById(btn.dataset.closeModal).classList.add("hidden");
      });
    });

    document.getElementById("encargoForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const name = document.getElementById("encargoName").value.trim();
      const brand = document.getElementById("encargoBrand").value.trim();
      const prod = document.getElementById("encargoProduct").value.trim();
      const city = document.getElementById("encargoCity").value.trim();
      const text = `¡Hola *Beauty Queen*! 💌 Quisiera cotizar un producto *por encargo*:\n• *Cliente:* ${name}\n• *Marca:* ${brand || "Por confirmar"}\n• *Producto:* ${prod}\n• *Ciudad:* ${city}`;
      window.open(`https://wa.me/${cfg.BRAND.whatsappNumber}?text=${encodeURIComponent(text)}`, "_blank", "noopener");
      document.getElementById("encargoModal").classList.add("hidden");
    });

    // Acceso Panel Admin
    document.getElementById("btnToggleAdmin").addEventListener("click", () => {
      if (!state.adminUnlocked) {
        const pin = prompt("Ingresa el PIN de administración de Beauty Queen:");
        if (pin !== String(cfg.ADMIN_PIN)) {
          showToast("PIN incorrecto");
          return;
        }
        state.adminUnlocked = true;
        sessionStorage.setItem("bq_admin_ok", "1");
      }
      document.getElementById("storeView").classList.add("hidden");
      document.getElementById("adminView").classList.remove("hidden");
      loadAdminData();
    });

    const backToStore = () => {
      document.getElementById("adminView").classList.add("hidden");
      document.getElementById("storeView").classList.remove("hidden");
      loadPublicCatalog();
    };
    document.getElementById("btnBackToStore").addEventListener("click", backToStore);
    document.getElementById("btnGoCatalog").addEventListener("click", backToStore);
    document.getElementById("btnRefreshAll").addEventListener("click", loadAdminData);

    // Tabs del Admin
    document.querySelectorAll(".admin-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        document.querySelectorAll(".admin-tab").forEach((t) => t.classList.remove("active"));
        document.querySelectorAll(".admin-panel").forEach((p) => p.classList.remove("active"));
        tab.classList.add("active");
        document.getElementById(tab.dataset.tab).classList.add("active");
      });
    });

    // Inventario & Modales Admin
    document.getElementById("adminSearchProduct").addEventListener("input", renderAdminProducts);
    document.getElementById("adminFilterCategory").addEventListener("change", renderAdminProducts);
    document.getElementById("adminFilterBrand").addEventListener("change", renderAdminProducts);
    document.getElementById("btnNewProduct").addEventListener("click", () => openEditProductModal(null));
    document.getElementById("prodCategory").addEventListener("change", () => updateModalBrandSelect());
    document.getElementById("productForm").addEventListener("submit", saveProductForm);

    document.getElementById("btnNewCategoryBrand").addEventListener("click", () => {
      document.getElementById("catBrandModal").classList.remove("hidden");
    });
    document.getElementById("newCategoryForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = document.getElementById("newCatName").value.trim();
      if (!name) return;
      await sb.from("categories").upsert({ name, slug: normalizeKey(name) }, { onConflict: "slug" });
      document.getElementById("newCatName").value = "";
      showToast("Categoría creada");
      loadAdminData();
    });
    document.getElementById("newBrandForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const category_id = document.getElementById("newBrandCategory").value;
      const name = document.getElementById("newBrandName").value.trim().toUpperCase();
      if (!name) return;
      await sb.from("brands").upsert({ category_id, name, slug: normalizeKey(name) }, { onConflict: "category_id,slug" });
      document.getElementById("newBrandName").value = "";
      showToast("Marca creada");
      loadAdminData();
    });

    // Carga masiva Excel e imágenes
    document.getElementById("btnDownloadTemplate").addEventListener("click", downloadExcelTemplate);
    document.getElementById("excelFileInput").addEventListener("change", (e) => {
      if (e.target.files[0]) handleExcelUpload(e.target.files[0]);
    });
    document.getElementById("bulkImagesInput").addEventListener("change", (e) => {
      if (e.target.files.length) handleBulkImagesUpload(e.target.files);
    });

    // Ventas y gastos
    document.getElementById("btnAddSaleItem").addEventListener("click", () => {
      const prodId = document.getElementById("saleProductSelect").value;
      const qty = parseInt(document.getElementById("saleItemQty").value || 1, 10);
      const prod = state.products.find((p) => p.id === prodId);
      if (!prod || qty <= 0) return;
      state.saleDraftItems.push({
        product_id: prod.id,
        product_name: prod.name,
        category_name: prod.category_name,
        brand_name: prod.brand_name,
        quantity: qty,
        unit_price: Number(prod.sale_price),
        unit_cost: Number(prod.cost_price)
      });
      renderSaleDraft();
    });
    ["saleShippingCost", "saleDiscountAmount", "salePaymentMode"].forEach((id) => {
      document.getElementById(id).addEventListener("change", renderSaleDraft);
    });
    document.getElementById("saleForm").addEventListener("submit", submitSaleForm);

    document.getElementById("expenseDate").valueAsDate = new Date();
    document.getElementById("expenseForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const { error } = await sb.from("expenses").insert({
        category: document.getElementById("expenseCategory").value,
        description: document.getElementById("expenseDescription").value.trim(),
        amount: Number(document.getElementById("expenseAmount").value),
        payment_method: document.getElementById("expenseMethod").value,
        expense_date: document.getElementById("expenseDate").value
      });
      if (error) {
        showToast(error.message);
        return;
      }
      document.getElementById("expenseForm").reset();
      document.getElementById("expenseDate").valueAsDate = new Date();
      showToast("Gasto registrado");
      loadAdminData();
    });
  }

  // Inicialización
  bindEvents();
  renderCart();
  loadPublicCatalog();
})();