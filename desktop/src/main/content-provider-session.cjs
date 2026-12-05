function createContentProviderSession({ gateway, config, model, billingAccount, supports, engineSupports, getController }) {
  let startedConfiguration = "";
  const configuration = () => JSON.stringify([gateway?.token() || '', gateway?.status().capabilities || {}]);

  function environment() {
    const providerEnvironment = { DEEPSEEK_MODEL: model };
    const gatewayToken = gateway?.token() || "";
    if (gatewayToken) providerEnvironment.XIAOXI_PROVIDER_ACCOUNT = billingAccount();
    startedConfiguration = configuration();
    const gatewayStatus = gateway?.status();
    if (gatewayStatus?.ready && config.caPem) {
      providerEnvironment.XIAOXI_PROVIDER_GATEWAY_CA_PEM = config.caPem;
    }
    if (engineSupports("deepseek")) {
      providerEnvironment.XIAOXI_PROVIDER_GATEWAY_ORIGIN = config.origin;
      providerEnvironment.DEEPSEEK_API_KEY = gatewayToken;
      providerEnvironment.DEEPSEEK_API_URL = gateway.url("/deepseek/chat/completions");
    }
    if (engineSupports("bailian")) {
      providerEnvironment.DASHSCOPE_API_KEY = gatewayToken;
      providerEnvironment.XIAOXI_BAILIAN_API_HOST = gateway.url("/bailian");
    }
    if (engineSupports("volcengine_tts")) {
      providerEnvironment.XIAOXI_PROVIDER_GATEWAY_TOKEN = gatewayToken;
      providerEnvironment.XIAOXI_PROVIDER_GATEWAY_ORIGIN = config.origin;
      providerEnvironment.XIAOXI_VOLCENGINE_TTS_GATEWAY_ENABLED = "1";
      providerEnvironment.XIAOXI_VOLCENGINE_TTS_API_KEY = gatewayToken;
      providerEnvironment.XIAOXI_VOLCENGINE_TTS_API_URL = gateway.url("/volcengine/tts/sse");
    }
    if (engineSupports("volcengine_asr")) {
      providerEnvironment.XIAOXI_PROVIDER_GATEWAY_TOKEN = gatewayToken;
      providerEnvironment.XIAOXI_PROVIDER_GATEWAY_ORIGIN = config.origin;
      providerEnvironment.XIAOXI_VOLCENGINE_ASR_GATEWAY_ENABLED = "1";
      providerEnvironment.XIAOXI_VOLCENGINE_ASR_API_KEY = gatewayToken;
      providerEnvironment.XIAOXI_VOLCENGINE_ASR_ENDPOINT = gateway.url("/volcengine/asr/recognize/flash");
    }
    providerEnvironment.XIAOXI_CONTENT_PROVIDER = "volcengine";
    if (engineSupports("volcengine_ark")) {
      providerEnvironment.XIAOXI_PROVIDER_GATEWAY_TOKEN = gatewayToken;
      providerEnvironment.XIAOXI_PROVIDER_GATEWAY_ORIGIN = config.origin;
      providerEnvironment.XIAOXI_VOLCENGINE_ARK_API_KEY = gatewayToken;
      providerEnvironment.XIAOXI_VOLCENGINE_ARK_API_URL = gateway.url("/volcengine/ark/chat/completions");
      providerEnvironment.XIAOXI_VOLCENGINE_ARK_API_HOST = gateway.url("/volcengine/ark");
      providerEnvironment.XIAOXI_VOLCENGINE_ARK_COMPATIBLE_ORIGIN = gateway.url("/volcengine/ark");
    }
    if (engineSupports("apimart")) {
      providerEnvironment.XIAOXI_PROVIDER_GATEWAY_ORIGIN = config.origin;
      providerEnvironment.APIMART_API_KEY = gatewayToken;
      providerEnvironment.APIMART_API_BASE_URL = gateway.url("/apimart");
      providerEnvironment.APIMART_IMAGE_MODEL = "gpt-image-2";
      // Covers draw their own Chinese headline; must match createCoverPriceReader.
      providerEnvironment.APIMART_COVER_MODEL = "gpt-image-2.5-ext";
    }
    return providerEnvironment;
  }

  async function beforeWork(capabilities = ["volcengine_ark", "volcengine_asr", "volcengine_tts"]) {
    const controller = getController();
    await gateway?.initialize({ verify: true });
    const requiredCapabilities = [...new Set(capabilities)];
    const missingCapabilities = requiredCapabilities.filter((capability) => !supports(capability));
    if (missingCapabilities.length) {
      throw Object.assign(new Error(`云端智能服务暂不可用（缺少：${missingCapabilities.join("、")}），当前任务未提交。`), {
        code: "PROVIDER_GATEWAY_UNAVAILABLE",
        requiredCapabilities: missingCapabilities
      });
    }
    if (startedConfiguration === configuration()) return;
    if (controller.status().state === 'ready') {
      const result = await controller.listTasks({ limit: 500 });
      const active = new Set(['queued', 'analyzing', 'rendering']);
      if ((result.items || []).some((task) => active.has(task.status))) {
        throw Object.assign(new Error('AI 授权已更新，请等待当前制作完成或取消后继续，已有结果会保留。'),
                            { code: 'CONTENT_ENGINE_PROVIDER_REFRESH_BUSY' });
      }
    }
    const restarted = await controller.restart();
    if (restarted.state !== 'ready') throw Object.assign(new Error('授权已更新，内容引擎尚未就绪。'),
                                                       { code: 'CONTENT_ENGINE_PROVIDER_REFRESH_FAILED' });
  }
  return { configuration, environment, beforeWork };
}

module.exports = { createContentProviderSession };
