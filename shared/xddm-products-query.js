(function () {
"use strict";

const VI_COLLATOR = new Intl.Collator("vi", {
  numeric: true,
  sensitivity: "base"
});

const PRODUCT_TYPE_ORDER = {
  primary: 0,
  partner: 1
};

function cleanText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function searchableText(value) {
  return cleanText(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase();
}

function normalizeProductType(value) {
  return cleanText(value).toLowerCase() === "partner" ? "partner" : "primary";
}

function compareOptionalText(left, right) {
  const leftText = cleanText(left);
  const rightText = cleanText(right);
  if (!leftText && !rightText) return 0;
  if (!leftText) return 1;
  if (!rightText) return -1;
  return VI_COLLATOR.compare(leftText, rightText);
}

function compareXddmBaseProducts(left = {}, right = {}) {
  const typeDifference = (PRODUCT_TYPE_ORDER[normalizeProductType(left.xddm_product_type || left.product_type)] ?? 1) -
    (PRODUCT_TYPE_ORDER[normalizeProductType(right.xddm_product_type || right.product_type)] ?? 1);
  if (typeDifference) return typeDifference;

  const tt20Difference = compareOptionalText(left.tt20, right.tt20);
  if (tt20Difference) return tt20Difference;

  const brandDifference = compareOptionalText(
    left.brand_name || left.standard_name || left.product_name,
    right.brand_name || right.standard_name || right.product_name
  );
  if (brandDifference) return brandDifference;

  return compareOptionalText(left.id, right.id);
}

function uniqueSortedValues(products, selector) {
  const valuesByKey = new Map();
  products.forEach(product => {
    const value = cleanText(selector(product));
    const key = searchableText(value);
    if (value && !valuesByKey.has(key)) valuesByKey.set(key, value);
  });
  return [...valuesByKey.values()].sort((left, right) => VI_COLLATOR.compare(left, right));
}

function productMatchesSearch(product, query) {
  if (!query) return true;
  const searchableFields = [
    product.id,
    product.tt20,
    product.tt40_group || product.tt40,
    product.brand_name || product.standard_name || product.product_name,
    product.active_ingredient || product.active_ingredient_tt40,
    product.strength,
    product.tender_dosage_form || product.dosage_form,
    product.route,
    product.unit,
    product.packaging,
    product.visa_number,
    product.manufacturer,
    product.country
  ];
  return searchableFields.some(value => searchableText(value).includes(query));
}

function buildXddmProductsSummary(products = [], options = {}) {
  const sourceProducts = Array.isArray(products)
    ? products.filter(product => product && typeof product === "object" && !Array.isArray(product))
    : [];
  const search = searchableText(options.search);
  const requestedProductType = cleanText(options.productType).toLowerCase();
  const productType = requestedProductType === "primary" || requestedProductType === "partner"
    ? requestedProductType
    : "";
  const activeIngredient = searchableText(options.activeIngredient);
  const tt40Group = searchableText(options.tt40Group);
  const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
  const requestedLimit = Number.parseInt(options.limit, 10);
  // Only the in-browser prepared layer supplies this flag; API queries remain capped.
  const limit = Math.min(options.prepared === true ? Math.max(1, sourceProducts.length) : 100,
    Math.max(1, Number.isFinite(requestedLimit) ? requestedLimit : 30));

  const filteredProducts = sourceProducts
    .filter(product => !productType || normalizeProductType(product.xddm_product_type || product.product_type) === productType)
    .filter(product => !activeIngredient || searchableText(product.active_ingredient || product.active_ingredient_tt40).includes(activeIngredient))
    .filter(product => !tt40Group || searchableText(product.tt40_group || product.tt40).includes(tt40Group))
    .filter(product => productMatchesSearch(product, search))
    .slice()
    .sort(compareXddmBaseProducts);

  const rows = filteredProducts.slice(offset, offset + limit);
  const nextOffset = offset + rows.length;
  const countByType = list => list.reduce((counts, product) => {
    counts[normalizeProductType(product.xddm_product_type || product.product_type)] += 1;
    return counts;
  }, { primary: 0, partner: 0 });
  const filteredCounts = countByType(filteredProducts);
  const unfilteredCounts = countByType(sourceProducts);

  return {
    rows,
    offset,
    limit,
    nextOffset,
    total: filteredProducts.length,
    unfilteredTotal: sourceProducts.length,
    primaryTotal: filteredCounts.primary,
    partnerTotal: filteredCounts.partner,
    unfilteredPrimaryTotal: unfilteredCounts.primary,
    unfilteredPartnerTotal: unfilteredCounts.partner,
    hasMore: nextOffset < filteredProducts.length,
    filterOptions: {
      productTypes: [
        { value: "primary", label: "SP chính" },
        { value: "partner", label: "SP khác" }
      ],
      activeIngredients: uniqueSortedValues(sourceProducts, product => product.active_ingredient || product.active_ingredient_tt40),
      tt40Groups: uniqueSortedValues(sourceProducts, product => product.tt40_group || product.tt40)
    }
  };
}

function buildXddmProductsLookup(products = []) {
  return (Array.isArray(products) ? products : [])
    .filter(product => product && typeof product === "object" && !Array.isArray(product))
    .slice()
    .sort(compareXddmBaseProducts);
}

const xddmProductsQuery = {
  buildXddmProductsLookup,
  buildXddmProductsSummary,
  compareXddmBaseProducts,
  normalizeProductType
};
if (typeof module !== "undefined" && module.exports) module.exports = xddmProductsQuery;
else window.SUPPLYDEMO_XDDM_PRODUCTS_QUERY = xddmProductsQuery;
})();
