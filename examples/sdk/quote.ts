import { publicApi } from "@starknet-innovation/qsb-sdk";

const api = publicApi({ baseUrl: "https://qsbvault.app" });
const { network, operationsEnabled } = await api.config();
const { slipstream_rate, submit_fee_rate } = await api.rates();
console.log({ network, operationsEnabled, slipstream_rate, submit_fee_rate });
