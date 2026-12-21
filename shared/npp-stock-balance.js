(() => {
  "use strict";

  function nppStockBalance(record, deals, toNumber) {
    const pickups = Array.isArray(record?.pickups) ? record.pickups : [];
    const taken = pickups.reduce((total, pickup) => {
      // A carry-over or a re-entry represents goods already recorded under the old workflow.
      if (pickup.deleted_at || pickup.legacy || pickup.stock_tracking === "already-deducted-v1") return total;
      return total + Math.max(0, toNumber(pickup.quantity));
    }, 0);
    const delivered = deals.reduce((total, deal) => {
      const sales = Array.isArray(deal.sales_records) ? deal.sales_records : [];
      return sales.reduce((sum, sale) => {
        if (sale.deleted_at || sale.reporting_basis !== "npp-hospital-delivery-v1") return sum;
        return sum + Math.max(0, toNumber(sale.quantity ?? sale.sold_quantity ?? sale.qty));
      }, total);
    }, 0);
    return taken - delivered;
  }

  if (typeof module !== "undefined" && module.exports) module.exports = nppStockBalance;
  else globalThis.SUPPLYDEMO_NPP_STOCK_BALANCE = nppStockBalance;
})();
