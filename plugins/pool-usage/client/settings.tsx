import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import {
  readSources,
  removeHub,
  removeSub2Api,
  saveMagpieConfig,
  savePreferences,
  testHub,
  testSub2Api,
  upsertHub,
  upsertSub2Api,
  type SourcesPublicConfig,
} from "../shared/contracts";
import { ActionButton, Chip } from "./kit";

export function PoolSettings({ theme, host }: PluginSurfaceProps) {
  const colors = theme.colors;
  const toast = useToast();
  const queries = useQueryClient();

  const fetchSources = useRpc(readSources);
  const callSaveMagpie = useRpc(saveMagpieConfig);
  const callSavePrefs = useRpc(savePreferences);
  const callUpsertHub = useRpc(upsertHub);
  const callRemoveHub = useRpc(removeHub);
  const callTestHub = useRpc(testHub);
  const callUpsertSub2Api = useRpc(upsertSub2Api);
  const callRemoveSub2Api = useRpc(removeSub2Api);
  const callTestSub2Api = useRpc(testSub2Api);

  const key = [host.id, "pool-usage", "sources"];
  const query = useQuery({ queryKey: key, queryFn: () => fetchSources({}) });

  // Magpie form state
  const [magpieUrl, setMagpieUrl] = useState("");
  const [magpieApiKey, setMagpieApiKey] = useState("");
  const [magpieKeyTouched, setMagpieKeyTouched] = useState(false);

  // New CPA Hub form state
  const [hubName, setHubName] = useState("");
  const [hubUrl, setHubUrl] = useState("");
  const [hubKey, setHubKey] = useState("");
  const [hubTestMsg, setHubTestMsg] = useState<string | null>(null);

  // New Sub2API form state
  const [s2aName, setS2aName] = useState("");
  const [s2aUrl, setS2aUrl] = useState("");
  const [s2aEmail, setS2aEmail] = useState("");
  const [s2aToken, setS2aToken] = useState("");
  const [s2aPassword, setS2aPassword] = useState("");
  const [s2aTestMsg, setS2aTestMsg] = useState<string | null>(null);

  useEffect(() => {
    if (query.data) {
      setMagpieUrl(query.data.magpie.url);
    }
  }, [query.data?.magpie.url]);

  const applyConfig = (next: SourcesPublicConfig) => {
    queries.setQueryData(key, next);
    void queries.invalidateQueries({ queryKey: [host.id, "pool-usage", "snapshot"] });
  };

  const magpieMutation = useMutation({
    mutationFn: callSaveMagpie,
    onSuccess: (next) => {
      applyConfig(next);
      setMagpieKeyTouched(false);
      setMagpieApiKey("");
      toast.show("Magpie 配置已保存", { variant: "success" });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const prefsMutation = useMutation({
    mutationFn: callSavePrefs,
    onSuccess: (next) => {
      applyConfig(next);
      toast.show("显示偏好已保存", { variant: "success" });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const addHubMutation = useMutation({
    mutationFn: callUpsertHub,
    onSuccess: (next) => {
      applyConfig(next);
      setHubName("");
      setHubUrl("");
      setHubKey("");
      setHubTestMsg(null);
      toast.show("CLIProxyAPI Hub 已保存", { variant: "success" });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const delHubMutation = useMutation({
    mutationFn: (id: string) => callRemoveHub({ id }),
    onSuccess: (next) => {
      applyConfig(next);
      toast.show("已移除 Hub");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const testHubMutation = useMutation({
    mutationFn: callTestHub,
    onSuccess: (res) => {
      setHubTestMsg(res.message);
      toast.show(res.message, { variant: res.ok ? "success" : "error" });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const addS2aMutation = useMutation({
    mutationFn: callUpsertSub2Api,
    onSuccess: (next) => {
      applyConfig(next);
      setS2aName("");
      setS2aUrl("");
      setS2aEmail("");
      setS2aToken("");
      setS2aPassword("");
      setS2aTestMsg(null);
      toast.show("Sub2API 站点已保存", { variant: "success" });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const delS2aMutation = useMutation({
    mutationFn: (id: string) => callRemoveSub2Api({ id }),
    onSuccess: (next) => {
      applyConfig(next);
      toast.show("已移除 Sub2API 站点");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  const testS2aMutation = useMutation({
    mutationFn: callTestSub2Api,
    onSuccess: (res) => {
      setS2aTestMsg(res.message);
      toast.show(res.message, { variant: res.ok ? "success" : "error" });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  if (query.isPending) {
    return <Text style={{ color: colors.foregroundMuted }}>正在读取号池配置…</Text>;
  }
  if (query.isError) {
    return (
      <View style={{ gap: 10 }}>
        <Text style={{ color: colors.statusDanger }}>{query.error.message}</Text>
        <ActionButton colors={colors} small label="重试" onPress={() => void query.refetch()} />
      </View>
    );
  }

  const cfg = query.data;

  return (
    <View style={{ gap: 22 }}>
      <Text style={{ color: colors.foregroundMuted, lineHeight: 20 }}>
        配置多号池配额来源。所有管理密钥、Token 与密码仅以 0600 权限保存在本机 daemon 目录，不回传明文、不写入对话日志。
      </Text>

      {/* 1. 原生配额面板偏好 */}
      <SettingsSection title="Paseo 原生配额面板">
        <SettingsCard>
          <SettingsSwitch
            label="展示号池聚合汇总卡"
            hint="按供应商将多账号聚合成单张卡片，接入 Paseo 原生配额面板与侧边栏钉选"
            value={cfg.preferences.exposePoolSummaryInUsage}
            disabled={prefsMutation.isPending}
            onValueChange={(exposePoolSummaryInUsage) =>
              prefsMutation.mutate({ ...cfg.preferences, exposePoolSummaryInUsage })
            }
          />
          <SettingsSwitch
            label="同时展示单账号明细卡"
            hint="开启后，每个账号也会单独出现在 Paseo 原生配额列表里（默认关闭以保持整洁）"
            value={cfg.preferences.exposeIndividualAccountsInUsage}
            disabled={prefsMutation.isPending}
            onValueChange={(exposeIndividualAccountsInUsage) =>
              prefsMutation.mutate({ ...cfg.preferences, exposeIndividualAccountsInUsage })
            }
          />
        </SettingsCard>
      </SettingsSection>

      {/* 2. Magpie */}
      <SettingsSection title="Magpie 网关（本机自动发现）">
        <SettingsCard>
          <SettingsSwitch
            label="启用 Magpie 配额读取"
            hint="自动读取 ~/.config/magpie/gateway.json 监听端口并请求 /v1/magpie/quotas"
            value={cfg.magpie.enabled}
            disabled={magpieMutation.isPending}
            onValueChange={(enabled) =>
              magpieMutation.mutate({
                enabled,
                url: magpieUrl,
                allowOfflineCache: cfg.magpie.allowOfflineCache,
              })
            }
          />
          <SettingsInput
            label="网关地址（可选）"
            hint="留空自动发现本机 Magpie；连接局域网另一台机器时可填 http://IP:3425"
            initialValue={cfg.magpie.url}
            placeholder="自动发现（默认 http://127.0.0.1:3425）"
            onChangeText={setMagpieUrl}
          />
          <SettingsInput
            label="局域网 API Key（可选）"
            hint={
              cfg.magpie.hasApiKey
                ? `已配置密钥（${cfg.magpie.apiKeyHint}）；留空不修改，输入新值可覆盖`
                : "仅在跨机访问局域网共享 Magpie 时需要填写"
            }
            initialValue=""
            placeholder="留空保持不变"
            secureTextEntry
            onChangeText={(text) => {
              setMagpieApiKey(text);
              setMagpieKeyTouched(true);
            }}
          />
          <SettingsSwitch
            label="离线缓存回退"
            hint="Magpie 网关未运行时，只读展示 ~/.config/magpie/quotas.json 最近缓存"
            value={cfg.magpie.allowOfflineCache}
            disabled={magpieMutation.isPending}
            onValueChange={(allowOfflineCache) =>
              magpieMutation.mutate({
                enabled: cfg.magpie.enabled,
                url: magpieUrl,
                allowOfflineCache,
              })
            }
          />
        </SettingsCard>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <ActionButton
            colors={colors}
            variant="primary"
            small
            label={magpieMutation.isPending ? "保存中…" : "保存 Magpie 配置"}
            disabled={magpieMutation.isPending}
            onPress={() =>
              magpieMutation.mutate({
                enabled: cfg.magpie.enabled,
                url: magpieUrl,
                allowOfflineCache: cfg.magpie.allowOfflineCache,
                ...(magpieKeyTouched ? { apiKey: magpieApiKey } : {}),
              })
            }
          />
        </View>
      </SettingsSection>

      {/* 3. CLIProxyAPI Hubs */}
      <SettingsSection title={`CLIProxyAPI Hub（${cfg.hubs.length}）`}>
        {cfg.hubs.length > 0 ? (
          <SettingsCard>
            {cfg.hubs.map((hub) => (
              <SettingsRow
                key={hub.id}
                label={hub.name}
                hint={`${hub.url} · 密钥 ${hub.hasManagementKey ? hub.keyHint : "未配置"}`}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Chip
                    colors={colors}
                    tone={hub.enabled ? "ok" : "default"}
                    label={hub.enabled ? "已启用" : "已停用"}
                  />
                  <ActionButton
                    colors={colors}
                    small
                    label={hub.enabled ? "停用" : "启用"}
                    onPress={() =>
                      addHubMutation.mutate({
                        id: hub.id,
                        name: hub.name,
                        url: hub.url,
                        enabled: !hub.enabled,
                      })
                    }
                  />
                  <ActionButton
                    colors={colors}
                    small
                    label="测试"
                    disabled={testHubMutation.isPending}
                    onPress={() => testHubMutation.mutate({ id: hub.id, url: hub.url })}
                  />
                  <ActionButton
                    colors={colors}
                    small
                    variant="danger"
                    label="删除"
                    disabled={delHubMutation.isPending}
                    onPress={() => delHubMutation.mutate(hub.id)}
                  />
                </View>
              </SettingsRow>
            ))}
          </SettingsCard>
        ) : null}

        <SettingsCard>
          <SettingsInput
            label="Hub 名称"
            placeholder="例如：主号池 CPA"
            initialValue={hubName}
            onChangeText={setHubName}
          />
          <SettingsInput
            label="Hub 地址"
            hint="支持直接粘贴管理面板地址（如 http://host:8317/management.html）"
            placeholder="http://127.0.0.1:8317"
            initialValue={hubUrl}
            onChangeText={setHubUrl}
          />
          <SettingsInput
            label="管理密钥（Management Key）"
            hint="填写明文管理密钥（非 config.yaml 中的 bcrypt 哈希）"
            placeholder="输入 CLIProxyAPI 管理密钥"
            initialValue={hubKey}
            secureTextEntry
            onChangeText={setHubKey}
          />
        </SettingsCard>
        {hubTestMsg ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12.5 }}>{hubTestMsg}</Text>
        ) : null}
        <View style={{ flexDirection: "row", gap: 8 }}>
          <ActionButton
            colors={colors}
            small
            label={testHubMutation.isPending ? "测试中…" : "测试连接"}
            disabled={testHubMutation.isPending || !hubUrl.trim() || !hubKey.trim()}
            onPress={() =>
              testHubMutation.mutate({ url: hubUrl.trim(), managementKey: hubKey.trim() })
            }
          />
          <ActionButton
            colors={colors}
            variant="primary"
            small
            label={addHubMutation.isPending ? "添加中…" : "添加 CLIProxyAPI Hub"}
            disabled={addHubMutation.isPending || !hubName.trim() || !hubUrl.trim() || !hubKey.trim()}
            onPress={() =>
              addHubMutation.mutate({
                name: hubName.trim(),
                url: hubUrl.trim(),
                enabled: true,
                managementKey: hubKey.trim(),
              })
            }
          />
        </View>
      </SettingsSection>

      {/* 4. Sub2API Sites */}
      <SettingsSection title={`Sub2API 站点（${cfg.sub2apis.length}）`}>
        {cfg.sub2apis.length > 0 ? (
          <SettingsCard>
            {cfg.sub2apis.map((site) => (
              <SettingsRow
                key={site.id}
                label={site.name}
                hint={`${site.url}${site.email ? ` · ${site.email}` : ""} · ${site.hasToken ? `Token ${site.tokenHint}` : site.hasPassword ? "邮箱密码登录" : "未配置凭证"}`}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Chip
                    colors={colors}
                    tone={site.enabled ? "ok" : "default"}
                    label={site.enabled ? "已启用" : "已停用"}
                  />
                  <ActionButton
                    colors={colors}
                    small
                    label={site.enabled ? "停用" : "启用"}
                    onPress={() =>
                      addS2aMutation.mutate({
                        id: site.id,
                        name: site.name,
                        url: site.url,
                        email: site.email,
                        enabled: !site.enabled,
                      })
                    }
                  />
                  <ActionButton
                    colors={colors}
                    small
                    label="测试"
                    disabled={testS2aMutation.isPending}
                    onPress={() => testS2aMutation.mutate({ id: site.id, url: site.url })}
                  />
                  <ActionButton
                    colors={colors}
                    small
                    variant="danger"
                    label="删除"
                    disabled={delS2aMutation.isPending}
                    onPress={() => delS2aMutation.mutate(site.id)}
                  />
                </View>
              </SettingsRow>
            ))}
          </SettingsCard>
        ) : null}

        <SettingsCard>
          <SettingsInput
            label="站点名称"
            placeholder="例如：团队 Sub2API"
            initialValue={s2aName}
            onChangeText={setS2aName}
          />
          <SettingsInput
            label="站点地址"
            placeholder="http://127.0.0.1:28080"
            initialValue={s2aUrl}
            onChangeText={setS2aUrl}
          />
          <SettingsInput
            label="Bearer Token（优先）"
            hint="填写用户 JWT Token；若留空则使用下方邮箱+密码自动登录"
            placeholder="可选"
            initialValue={s2aToken}
            secureTextEntry
            onChangeText={setS2aToken}
          />
          <SettingsInput
            label="登录邮箱（自动登录用）"
            placeholder="member@example.com"
            initialValue={s2aEmail}
            onChangeText={setS2aEmail}
          />
          <SettingsInput
            label="登录密码（自动登录用）"
            placeholder="可选"
            initialValue={s2aPassword}
            secureTextEntry
            onChangeText={setS2aPassword}
          />
        </SettingsCard>
        {s2aTestMsg ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12.5 }}>{s2aTestMsg}</Text>
        ) : null}
        <View style={{ flexDirection: "row", gap: 8 }}>
          <ActionButton
            colors={colors}
            small
            label={testS2aMutation.isPending ? "测试中…" : "测试连接"}
            disabled={
              testS2aMutation.isPending ||
              !s2aUrl.trim() ||
              (!s2aToken.trim() && (!s2aEmail.trim() || !s2aPassword))
            }
            onPress={() =>
              testS2aMutation.mutate({
                url: s2aUrl.trim(),
                email: s2aEmail.trim(),
                token: s2aToken.trim(),
                password: s2aPassword,
              })
            }
          />
          <ActionButton
            colors={colors}
            variant="primary"
            small
            label={addS2aMutation.isPending ? "添加中…" : "添加 Sub2API 站点"}
            disabled={
              addS2aMutation.isPending ||
              !s2aName.trim() ||
              !s2aUrl.trim() ||
              (!s2aToken.trim() && (!s2aEmail.trim() || !s2aPassword))
            }
            onPress={() =>
              addS2aMutation.mutate({
                name: s2aName.trim(),
                url: s2aUrl.trim(),
                email: s2aEmail.trim(),
                enabled: true,
                token: s2aToken.trim(),
                password: s2aPassword,
              })
            }
          />
        </View>
      </SettingsSection>
    </View>
  );
}
