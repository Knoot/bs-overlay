import { computed, Directive, inject, input, signal } from '@angular/core';
import { OverlayStateService } from '../services/overlay-state.service';
import { OverlayConfigService } from '../services/overlay-config.service';
import { getImageProxyUrls } from './proxy-image-url';

@Directive({
  selector: 'img[appProxyImage]',
  standalone: true,
  host: {
    '[src]': 'source()',
    '(error)': 'onError()'
  }
})
export class ProxyImageDirective {
  readonly appProxyImage = input.required<string>();
  private readonly state = inject(OverlayStateService);
  private readonly configService = inject(OverlayConfigService);
  private readonly config = computed(() => this.state.settings().config);
  private readonly failedProxyRequest = signal<{ urls: string[]; nextIndex: number } | null>(null);

  private readonly proxyUrls = computed(() =>
    getImageProxyUrls(this.appProxyImage(), this.configService.getApiProxyPrefixes(this.config()), this.config().proxyImages)
  );

  private readonly proxyIndex = computed(() => {
    const failed = this.failedProxyRequest();
    return failed?.urls === this.proxyUrls() ? failed.nextIndex : 0;
  });

  readonly source = computed(() => this.proxyUrls()[this.proxyIndex()] ?? this.appProxyImage());

  onError(): void {
    const urls = this.proxyUrls();
    const index = this.proxyIndex();
    if (index < urls.length) {
      this.failedProxyRequest.set({ urls, nextIndex: index + 1 });
    }
  }
}
