<template>
  <div class="cf-container h-[100vh] w-100 flex items-center justify-center" :class="{ 'has-app-update-banner': appUpdateInfo.update }">
    <div v-if="appUpdateInfo.update" class="app-update-banner" role="alert">
      {{ $t('appUpdateAvailable', { version: appUpdateInfo.latest_version }) }}
    </div>
    <form id="cf-form" method="post" @submit.prevent class="w-full max-w-[650px] mx-auto px-4 min-w-[320px]">
      <Card class="w-full">
        <CardHeader>
          <CardTitle class="flex w-full items-center justify-between">
            <div class="flex items-center">
              <img src="https://raw.githubusercontent.com/rdimascio/icons/master/icons/cloudflare.svg" class="h-[25px]" alt="Cloudflare Logo">
              <span class="ml-3">Cloudflared-web</span>
            </div>
            <div class="flex items-center gap-2">
              <HoverCard v-if="savedToken.length > 0 && tunnelId.length > 0 && config.start" :open-delay="100" :close-delay="100">
                <HoverCardTrigger as-child>
                  <Button as="a" :href="`https://dash.cloudflare.com/?to=/:account/tunnels/${tunnelId}/routes`" target="_blank" size="xs" variant="outline" class="create-btn rounded-full border-[#c98816] text-white hover:bg-[#c98816] hover:text-white">
                    + {{ $t('Add Route') }}
                  </Button>
                </HoverCardTrigger>
                <HoverCardContent side="top" :side-offset="12" class="w-auto p-2" style="background-color: #fff">
                  <small>{{ $t('Add new route for this tunnel') }}</small>
                </HoverCardContent>
              </HoverCard>
              <HoverCard v-if="savedToken.length === 0 || token.trim().length === 0" :open-delay="100" :close-delay="100">
                <HoverCardTrigger as-child>
                  <Button as="a" href="https://dash.cloudflare.com/?to=/:account/tunnels/create" target="_blank" size="xs" variant="outline" class="create-btn rounded-full border-[#c98816] text-white hover:bg-[#c98816] hover:text-white">
                    + {{ $t('New Tunnel') }}
                  </Button>
                </HoverCardTrigger>
                <HoverCardContent side="top" :side-offset="12" class="w-auto p-2" style="background-color: #fff">
                  <small>{{ $t('Create a Cloudflare Tunnel') }}</small>
                </HoverCardContent>
              </HoverCard>
            </div>
          </CardTitle>
          <CardDescription>{{ $t('A simple UI to run Cloudflare Tunnel') }}</CardDescription>
        </CardHeader>
        <CardContent>

          <Alert v-if="updateInfo.update || updating" variant="default" class="mb-4" style="background-color: #fff; color: #777; border-color: #aa0">
            <AlertTitle>💡 {{ $t('A new version is available!') }}</AlertTitle>
            <AlertDescription class="ml-2 mt-2" v-html="$t('updateDockerImage', { version: updateInfo.latest_version })">
            </AlertDescription>
            <div class="ml-2 mt-3">
              <button type="button" class="update-btn" :disabled="updating" @click.prevent="installUpdate">
                <svg v-if="updating" class="spinner animate-spin" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                  <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" opacity="0.25" />
                  <path d="M22 12a10 10 0 0 0-10-10" stroke="currentColor" stroke-width="4" stroke-linecap="round" />
                </svg>
                {{ updating ? $t('Downloading update...') : $t('Install Update') }}
              </button>
            </div>
          </Alert>

          <form id="cf-form" method="post" @submit.prevent>
            <div class="grid items-center w-full gap-4">
              <div class="flex flex-col space-y-1.5">
                <Label>{{ $t('Enter Tunnel Connector Token:') }}</Label>
                <div class="flex w-full items-center gap-1.5 max-[540px]:flex-col">
                  <div class="flex-grow w-full">
                    <HoverCard :open-delay="100" :close-delay="100" v-if="!tipDontShowAgain && token.trim().length === 0">
                      <HoverCardTrigger as-child>
                        <Input id="name" placeholder="cloudflared service install eyJhIjoiO34sdfsdf43wrwsefs43csefw3" v-model="token" />
                      </HoverCardTrigger>
                      <HoverCardContent class="w-[400px] p-2" style="background-color: #fff">
                        <h5>💡 {{ $t('Tip') }}</h5>
                        <hr class="mt-2">
                        <div class="p-2">
                          <small>{{ $t('You can also enter the entire command into the input like:') }}
                            <br>
                            <code style="border:1px solid hsl(var(--input));border-radius: 5px;padding: 5px;">cloudflared service install eyJhIjoiO...</code>
                            <br>
                            {{ $t('The token will be automatically extracted from it.') }}
                          </small>
                        </div>
                        <div class="flex w-full justify-end mt-2">
                          <Button @click="tipDontShowAgain = true" size="xs" variant="outline">{{ $t('Do not show again') }}</Button>
                        </div>
                      </HoverCardContent>
                    </HoverCard>
                    <Input id="name" placeholder="cloudflared service install eyJhIjoiO34sdfsdf43wrwsefs43csefw3" v-model="token" :disabled="config.start" v-else/>
                  </div>
                  <div>
                    <Button v-if="changed || token.trim().length == 0" @click.prevent="save" class="start-btn">{{ $t('Save') }}</Button>
                    <Button v-else-if="token.trim().length && !empty" @click.prevent="start" class="start-btn" :class="{running: config.start}" :disabled="starting" :title="config.start ? $t('Cloudflared is currently running') : $t('Cloudflared is not running')">
                      {{ config.start ? $t('Stop') : $t('Start') }}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </form>
        </CardContent>
        <CardFooter class="flex justify-center px-6 pb-6">
          <!--          <Dialog>-->
          <!--            <DialogTrigger as-child>-->
          <!--              <Button variant="link" size="xs">-->
          <!--                {{ $t('Local Configuration') }}-->
          <!--              </Button>-->
          <!--            </DialogTrigger>-->
          <!--            <DialogContent class="sm:max-w-[800px] grid-rows-[auto_minmax(0,1fr)_auto] p-0 h-[90vh]">-->
          <!--              <DialogHeader class="p-6 pb-0">-->
          <!--                <DialogTitle>{{ $t('Advanced Configuration') }}</DialogTitle>-->
          <!--                <DialogDescription>-->
          <!--                  {{ $t('For advanced Cloudflare Tunnel configuration. See the') }}-->
          <!--                  <a href="https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/configure-tunnels/local-management/configuration-file/" style="color: #f70" target="_blank">{{ $t('documentation') }}</a>-->
          <!--                  {{ $t('for more information.') }}-->
          <!--                </DialogDescription>-->
          <!--              </DialogHeader>-->
          <!--              <div class="grid gap-4 py-4 overflow-y-auto px-6">-->
          <!--                <div class="flex flex-col">-->
          <!--                  <prism-editor :readonly="config.start" v-model="yaml" :highlight="highlighter" line-numbers :tab-size="4"-->
          <!--                    placeholder="ingress:"-->
          <!--                  ></prism-editor>-->
          <!--                </div>-->
          <!--              </div>-->
          <!--              <DialogFooter class="p-6 pt-0 flex justify-between" v-if="!config.start">-->
          <!--                <Button variant="link" @click="yaml = ''">{{ $t('Clear') }}</Button>-->
          <!--                <Button type="submit" @click="saveConfig">-->
          <!--                  {{ $t('Save Config') }}-->
          <!--                </Button>-->
          <!--              </DialogFooter>-->
          <!--            </DialogContent>-->
          <!--          </Dialog>-->

        </CardFooter>
        <div class="flex items-center justify-center" style="font-size: 0.65em">
          <a href="https://dash.cloudflare.com/?to=/:account/tunnels" target="_blank" class="inline-flex items-center">
            <img src="https://raw.githubusercontent.com/rdimascio/icons/master/icons/cloudflare.svg" class="w-[20px] mr-1" alt="Cloudflare Logo">
            {{ $t('Go to my Tunnels Dashboard') }}
          </a>
          <div class="inline mx-3" style="color: #777">|</div>
          <a href="https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/" target="_blank" class="inline-flex">
            {{ $t('Get Started with Cloudflare Tunnels') }}
          </a>
          <div class="inline mx-3" style="color: #777">|</div>
          <a href="https://github.com/WisdomSky/Cloudflared-web" target="_blank" class="inline-flex items-center">
            <img src="https://raw.githubusercontent.com/rdimascio/icons/master/icons/github.svg" class="w-[15px] mr-1" alt="Github Logo" style="filter: invert(1)">
            {{ $t('Github') }}
          </a>
        </div>
        <Separator class="my-2" />
        <div class="flex justify-center mb-2" style="color: #777; font-size: 0.6em" v-if="version.trim().length || appUpdateInfo.current_version.trim().length">
          <code v-if="appUpdateInfo.current_version.trim().length && version.trim().length">app version v{{ appUpdateInfo.current_version }}. {{ version }}</code>
          <code v-else-if="appUpdateInfo.current_version.trim().length">app version v{{ appUpdateInfo.current_version }}</code>
          <code v-else>{{ version }}</code>
        </div>
      </Card>
      <div class="mt-10 text-center">{{ $t('Help and support this project by sponsoring us on') }} <a href="https://github.com/sponsors/WisdomSky" target="_blank" class="text-yellow-400 font-bold underline">Github</a>. 💖</div>
      <div class="text-center text-xs text-gray-600">{{ $t('All sponsors will be listed and featured here in the future.') }}</div>
    </form>

    <Dialog :open="errorDialog.open" @update:open="onErrorDialogOpenChange">
      <DialogContent class="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{{ $t('Failed to start Cloudflared') }}</DialogTitle>
          <DialogDescription>{{ $t('Cloudflared failed to start with the following error:') }}</DialogDescription>
        </DialogHeader>
        <pre class="start-error-message">{{ errorDialog.message }}</pre>
        <DialogFooter>
          <DialogClose as-child>
            <Button type="button">{{ $t('Close') }}</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Toaster class="pointer-events-auto" />
    <div class="locale">
      <Select style="border: 0" v-model="locale">
        <SelectTrigger>
          <SelectValue placeholder="Select a Language" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="en">English (EN)</SelectItem>
          <SelectItem value="zh-CN">中文 (zh-CN)</SelectItem>
          <SelectItem value="de">Deutsch (DE)</SelectItem>
          <SelectItem value="pt-BR">Português (pt-BR)</SelectItem>
          <SelectItem value="ru">русский (RU)</SelectItem>
          <SelectItem value="ja">日本語 (JA)</SelectItem>
          <SelectItem value="fr">Français (FR)</SelectItem>
          <SelectItem value="tr">Türkçe (TR)</SelectItem>
          <SelectItem value="id">Bahasa Indonesia (ID)</SelectItem>
          <SelectItem value="bg">Български (BG)</SelectItem>
        </SelectContent>
      </Select>
    </div>
  </div>
</template>



<script setup lang="ts">

  import {ref, reactive, onBeforeMount, onBeforeUnmount, watch} from 'vue'
  import Button from "@/components/ui/button/Button.vue";
  import { useColorMode } from '@vueuse/core'
  import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from "@/components/ui/card";
  import { Alert, AlertTitle, AlertDescription} from "@/components/ui/alert";
  import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
  import Separator from "@/components/ui/separator/Separator.vue";
  import Input from "@/components/ui/input/Input.vue";
  import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
  import {Label} from "radix-vue";
  import { Toaster } from '@/components/ui/sonner'
  import $i18n from './i18n.ts'
  import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogClose } from '@/components/ui/dialog'
  // import {PrismEditor} from "vue-prism-editor";
  // import 'vue-prism-editor/dist/prismeditor.min.css'; // import the styles somewhere
  // import { highlight, languages } from 'prismjs';
  // import 'prismjs/components/prism-yaml';
  // import 'prismjs/themes/prism-tomorrow.css'; // import syntax highlighting styles
  // import { toast } from 'vue-sonner'


  useColorMode();


  const yaml = ref<string>("");


  const locale = ref<any>(localStorage.getItem('locale') || "en");


  watch(locale, (val) => {
    $i18n.global.locale = val;
    localStorage.setItem('locale', val);
  })

  // const highlighter = (code: string) => highlight(code, languages.yaml, 'yaml');



  const endpoint = "";

  const config = reactive<{ config: string, token: string, start: boolean }>({config: '', token: '', start: false});

  const token = ref<string>('');

  const savedToken = ref<string>('');

  const tunnelId = ref<string>('');

  const tipDontShowAgain = ref<boolean>(localStorage.getItem('tip_dont_show_again') === "true" || false);

  watch(tipDontShowAgain, () => {
    localStorage.setItem('tip_dont_show_again', tipDontShowAgain.value ? 'true' : 'false');
  });

  const version = ref<string>('');

  const updateInfo = reactive<{
    current_version: string,
    latest_version: string,
    update: boolean
  }>({
    current_version: '',
    latest_version: '',
    update: false
  });

  const appUpdateInfo = reactive<{
    current_version: string,
    latest_version: string,
    update: boolean
  }>({
    current_version: '',
    latest_version: '',
    update: false
  });

  const changed = ref<boolean>(false);

  const empty = ref<boolean>(true);

  const updating = ref<boolean>(false);

  const UPDATE_STATUS_POLL_INTERVAL_MS = 1000;
  let updateStatusTimer: ReturnType<typeof setTimeout> | null = null;
  let updateStatusPolling = false;
  let updateReloading = false;

  const starting = ref<boolean>(false);

  const errorDialog = reactive<{ open: boolean, message: string }>({ open: false, message: '' });

  function onErrorDialogOpenChange(open: boolean) {
    errorDialog.open = open;
  }

  onBeforeMount(async () => await init());

  onBeforeUnmount(() => {
    stopUpdateStatusPolling();
  });


  async function start() {
    if (starting.value) {
      return;
    }

    const targetStart = !config.start;
    starting.value = true;

    try {
      const res = await fetch(endpoint + '/start', {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          start: targetStart
        })
      });

      const message = (await res.text()).trim();

      if (!res.ok) {
        if (targetStart) {
          config.start = false;
        }
        errorDialog.message = message || $i18n.global.t('Failed to start Cloudflared');
        errorDialog.open = true;
        return;
      }

      config.start = targetStart;
    } catch (e) {
      if (targetStart) {
        config.start = false;
      }
      const message = e instanceof Error ? e.message.trim() : String(e).trim();
      errorDialog.message = message || $i18n.global.t('Failed to start Cloudflared');
      errorDialog.open = true;
    } finally {
      starting.value = false;
    }
  }

  function extractTunnelId(value: string): string {
    try {
      if (typeof value !== 'string') {
        return '';
      }

      const trimmed = value.trim();
      if (!trimmed) {
        return '';
      }

      const normalized = trimmed
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .replace(/\s+/g, '')
        .replace(/=+$/, '');

      if (!normalized || normalized.length % 4 === 1) {
        return '';
      }

      const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
      const parsed = JSON.parse(atob(padded));

      if (!parsed || typeof parsed !== 'object' || typeof parsed.t !== 'string') {
        return '';
      }

      const id = parsed.t.trim();
      return /^[A-Za-z0-9_-]+$/.test(id) ? id : '';
    } catch (e) {
      return '';
    }
  }

  async function save() {

    const res = await fetch(endpoint + '/token', {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        token: token.value
      })
    })

    if (res.status === 200) {
      changed.value = false;
    }

    const trimmedToken = token.value.trim();
    savedToken.value = trimmedToken;
    tunnelId.value = extractTunnelId(trimmedToken);
    empty.value = trimmedToken.length === 0;

  }

  function showUpdateFailure(message: string) {
    const trimmed = message.trim();
    const prefix = $i18n.global.t('Failed to update cloudflared.');
    if (!trimmed) {
      alert(prefix);
      return;
    }
    if (trimmed.startsWith('Failed to update cloudflared') || trimmed.startsWith(prefix)) {
      alert(trimmed);
      return;
    }
    alert(prefix + ' ' + trimmed);
  }

  function stopUpdateStatusPolling() {
    updateStatusPolling = false;
    if (updateStatusTimer !== null) {
      clearTimeout(updateStatusTimer);
      updateStatusTimer = null;
    }
  }

  function finishUpdateFromStatus(errorMessage: unknown) {
    stopUpdateStatusPolling();
    const message = typeof errorMessage === 'string' ? errorMessage.trim() : '';
    if (message.length > 0) {
      updating.value = false;
      showUpdateFailure(message);
      return;
    }
    // Keep the button disabled until the page reloads.
    if (!updateReloading) {
      updateReloading = true;
      window.location.reload();
    }
  }

  function startUpdateStatusPolling() {
    if (updateStatusPolling) {
      return;
    }
    updateStatusPolling = true;

    const poll = async () => {
      if (!updateStatusPolling) {
        return;
      }
      try {
        const res = await fetch(endpoint + '/update/status');
        if (res.ok) {
          const status = await res.json();
          if (status && status.updating === true) {
            updating.value = true;
          } else {
            finishUpdateFromStatus(status ? status.error : null);
            return;
          }
        } else if (res.status === 404) {
          stopUpdateStatusPolling();
          return;
        }
      } catch (e) {
        // Ignore transient polling errors and keep checking.
      }

      if (updateStatusPolling) {
        updateStatusTimer = setTimeout(poll, UPDATE_STATUS_POLL_INTERVAL_MS);
      }
    };

    updateStatusTimer = setTimeout(poll, UPDATE_STATUS_POLL_INTERVAL_MS);
  }

  async function syncUpdateStatus() {
    try {
      const res = await fetch(endpoint + '/update/status');
      if (!res.ok) {
        return;
      }
      const status = await res.json();
      if (status && status.updating === true) {
        updating.value = true;
        startUpdateStatusPolling();
      }
    } catch (e) {
      // If the status endpoint is unreachable, treat the update as not running.
    }
  }

  async function installUpdate() {
    if (updating.value) {
      return;
    }

    updating.value = true;

    try {
      const payload: { version?: string } = {};
      if (typeof updateInfo.latest_version === 'string' && updateInfo.latest_version.trim().length > 0) {
        payload.version = updateInfo.latest_version.trim();
      }

      const res = await fetch(endpoint + '/update', {
        method: 'POST',
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload)
      });

      if (!res.ok) {
        throw new Error(await res.text());
      }

      // Keep the button disabled while the page reloads.
      window.location.reload();
    } catch (e) {
      updating.value = false;
      const message = e instanceof Error ? e.message : String(e);
      showUpdateFailure(message);
    }
  }


  // async function saveConfig() {
  //   const res = await fetch(endpoint + '/advanced/config/local', {
  //     method: "POST",
  //     headers: {
  //       "Content-Type": "application/json",
  //     },
  //     body: JSON.stringify({
  //       yaml: yaml.value
  //     })
  //   })
  //
  //   toast(res.status === 200 ? 'Save Successful' : 'Save Failed', {
  //     description: await res.text()
  //   })
  // }

  async function init() {

    await syncUpdateStatus();

    version.value = await (await fetch(endpoint + '/version')).text();
    yaml.value = await (await fetch(endpoint + '/advanced/config/local')).text();

    const json = await (await fetch(endpoint + '/config')).json();
    const initialToken = typeof json.token === 'string' ? json.token : '';
    config.token = initialToken;
    empty.value = initialToken.trim().length === 0;
    token.value = initialToken;
    savedToken.value = initialToken.trim();
    tunnelId.value = extractTunnelId(savedToken.value);

    config.start = json.start;

    watch(token, () => {

      let extractToken = token.value.split(' ');
      if (extractToken[extractToken.length - 1] !== token.value) {
        token.value = extractToken[extractToken.length - 1];
      }

      changed.value = true
    });

    const info = await (await fetch(endpoint + '/new-version')).json();

    updateInfo.current_version = info.current_version;
    updateInfo.latest_version = info.latest_version;
    updateInfo.update = info.update;

    const appInfo = await (await fetch(endpoint + '/app-version')).json();

    appUpdateInfo.current_version = appInfo.current_version;
    appUpdateInfo.latest_version = appInfo.latest_version;
    appUpdateInfo.update = appInfo.update;

  }

</script>


<style scoped lang="scss">

.start-error-message {
  margin: 0;
  padding: 0.75rem;
  max-height: 240px;
  overflow-y: auto;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.85rem;
  line-height: 1.4;
  color: hsl(var(--foreground));
  background-color: hsl(var(--muted));
  border: 1px solid hsl(var(--border));
  border-radius: 0.375rem;
}

.cf-container {

  &.has-app-update-banner {
    padding-top: 3.2rem;

    .locale {
      top: 3.5rem;
    }
  }

  .app-update-banner {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    z-index: 1000;
    background-color: #b08a2e;
    color: #1b1b1b;
    padding: 0.7rem 1rem;
    font-size: 0.95rem;
    line-height: 1.35;
    text-align: left;
  }

  @media (max-width: 540px) {
    &.has-app-update-banner {
      padding-top: 4.2rem;

      .locale {
        top: 4.5rem;
      }
    }

    .app-update-banner {
      padding: 0.6rem 0.75rem;
      font-size: 0.85rem;
    }
  }

  a.create-btn {
    background-color: #c98816;
    transition: transform 0.15s ease-in;
    transform-origin: center;

    &:hover {
      text-decoration: none;
      outline: 1px solid #fff;
      transform: scale(1.1);
    }

  }

  button.start-btn {
    background-color: #c98816;
    color: #fff;


    &.running {
      background-color: #a33;
    }

    &:hover {
      opacity: 0.75;
    }

    &:active {
      opacity: 1 !important;
      box-shadow: 0 0 15px 0 #dbb378a0;

    }

    &:disabled {
      opacity: 0.65;
      cursor: not-allowed;
    }

  }


  button.update-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.75rem;
    background-color: #a33;
    color: #fff;
    font-size: 0.8rem;
    line-height: 1.25rem;
    border: 0;
    border-radius: 0.375rem;
    cursor: pointer;
    transition: opacity 0.15s ease-in;

    &:hover {
      opacity: 0.85;
    }

    &:disabled {
      opacity: 0.65;
      cursor: not-allowed;
    }

    .spinner {
      display: inline-block;
      width: 1em;
      height: 1em;
      flex-shrink: 0;
    }
  }

  a:hover {
    text-decoration: underline;
  }

  .locale {
    position: absolute;
    top: 5px;
    right: 5px;

    & ::v-deep(button[role="combobox"]) {
      border: 0;
      outline: none;
    }

  }

}

</style>
