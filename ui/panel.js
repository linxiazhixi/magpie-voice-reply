(async () => {
  try {
    const theme = await magpie.ready;
    const options = await magpie.options.get();
    const port = Number.isInteger(options?.panelPort) ? options.panelPort : 3488;
    let service = magpie.service;
    if (!service) {
      const host = location.hostname.toLowerCase();
      const local = !host || host === "localhost" || host.endsWith(".localhost") ||
        host === "::1" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
      if (!local) {
        document.getElementById("status").textContent = "当前 Magpie 未提供远程面板服务地址，请检查 Magpie 版本及页面服务设置。";
        return;
      }
      service = `http://127.0.0.1:${port}/`;
    }
    const address = new URL(service);
    address.searchParams.set("theme", theme?.dark ? "dark" : "light");
    address.searchParams.set("embedded", magpie.context?.provider ? "provider" : "1");
    setTimeout(() => {
      document.getElementById("status").textContent = "本地语音播报服务未连接，请检查插件是否已开启或端口是否被占用。";
      document.getElementById("retry").hidden = false;
    }, 6000);
    location.replace(address.href);
  } catch {
    document.getElementById("status").textContent = "面板初始化失败，请重新打开页面或查看 Magpie 插件日志。";
    document.getElementById("retry").hidden = false;
  }
})();
