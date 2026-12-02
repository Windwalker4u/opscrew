// The Azure DevOps git platform adapter (feature 059); the definition lands with T5906.
export {
  AZURE_DEVOPS_TOKEN_SCOPES,
  AzureDevOpsClient,
  type AzureDevOpsClientOptions,
} from "./client";
export {
  AZURE_DEVOPS_SERVICES_HOST,
  apiBase,
  isAzureDevOpsServices,
  parseAzureDevOpsRemote,
} from "./remote";
