export { ScalewayCatalog, StaticScalewayCatalog } from "./catalog";
export {
  readScalewayCredentials,
  SCALEWAY_API_URL,
  SCALEWAY_CREDENTIALS_HINT,
  SCALEWAY_ENV,
  SCALEWAY_KEYS_URL,
  type ScalewayCatalogProduct,
  ScalewayCatalogProductSchema,
  ScalewayClient,
  type ScalewayClientOptions,
  type ScalewayCredentials,
  type ScalewayProductServerSpec,
  ScalewayProductServerSpecSchema,
  type ScalewayServer,
  ScalewayServerSchema,
  type ScalewaySnapshot,
  ScalewaySnapshotSchema,
  type ScalewayVolume,
  ScalewayVolumeSchema,
} from "./client";
export {
  SCALEWAY_CREDENTIALS,
  type ScalewayConnector,
  scalewayConnector,
} from "./connector";
export { definition } from "./definition";
export {
  parseScalewayZonalId,
  type ScalewayServerApiOptions,
  scalewayServerApi,
} from "./servers";
export {
  HOURS_A_MONTH,
  IPV4_HOURLY,
  IPV4_MONTHLY,
  isSupportedScalewayZone,
  LOCAL_VOLUME_PER_GB_HOUR,
  LOCAL_VOLUME_PER_GB_MONTH,
  roundHourlyEur,
  SNAPSHOT_PER_GB_HOUR,
  SNAPSHOT_PER_GB_MONTH,
  STATIC_PRICES_AS_OF,
  SUPPORTED_ZONES,
  scalewayServerRateEur,
  staticScalewayOffers,
  UBUNTU_24_04_IMAGE,
} from "./static-prices";
