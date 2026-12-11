// Apple App Store Connect API Module

// Re-export types
export * from './types';

// Re-export client utilities
export {
  generateJWT,
  clearTokenCache,
  validateAppleCredentials,
  appleApiRequest,
  AppleApiError,
  parseAppleRateLimitHeader,
  type AppleApiRequestOptions,
  type AppleRateLimitInfo,
  testAppleConnection,
  getAppIdForBundleId,
} from './client';

// Re-export territory utilities
export {
  APPLE_TERRITORIES,
  alpha2ToAlpha3,
  alpha3ToAlpha2,
  getTerritoryByAlpha2,
  getTerritoryByAlpha3,
  getCurrencyForTerritory,
  getAllTerritories,
  getTerritoriesSortedByName,
  getTerritoriesForCurrency,
} from './territories';

export { inAppPurchasePriceView, type InAppPurchasePriceView } from './iap-price-state';

// Re-export product operations
export {
  listInAppPurchases,
  getInAppPurchase,
  getBaseTerritoryForProduct,
  listInAppPurchasePriceEntries,
  type InAppPurchasePriceEntry,
  getAvailablePricePoints,
  updateInAppPurchasePrice,
  updateInAppPurchasePrices,
  getInAppPurchaseManualPrices,
  replaceInAppPurchaseManualPrices,
  type InAppPurchaseManualPrice,
  resolvePPPPricesToPricePoints,
  findClosestPricePoint,
  getInAppPurchasePricePointsForTerritory,
  type PPPResolutionResult,
} from './products';

// Re-export app price operations
export {
  getAppPriceSchedule,
  getAppPrices,
  updateAppPriceSchedule,
  resolveAppPricesToPricePoints,
} from './app-price';

// Re-export subscription operations
export {
  listSubscriptionGroups,
  listSubscriptions,
  getSubscription,
  getSubscriptionById,
  getSubscriptionPrices,
  getSubscriptionPricePoints,
  updateSubscriptionPrice,
  deleteSubscriptionPrice,
  applySubscriptionPriceChanges,
  toAppleTerritoryId,
  formatSubscriptionPeriod,
  type SubscriptionPricesResult,
  type SubscriptionPriceChange,
  type ScheduledPriceSnapshot,
  type TerritoryPriceOutcome,
} from './subscriptions';
