import { CommonModule } from '@angular/common';
import { Component, ElementRef, EventEmitter, Input, OnChanges, OnDestroy, Output, SimpleChanges, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DEFAULT_CONFIG, DEFAULT_PROXY_CONFIG } from '../../constants/overlay.constants';
import { OverlayConfig } from '../../models/overlay.models';
import { OverlayConfigService } from '../../services/overlay-config.service';

@Component({
  selector: 'app-settings-modal',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './settings-modal.component.html',
  styles: [':host { display: contents; }']
})
export class SettingsModalComponent implements OnChanges, OnDestroy {
  private readonly configService = inject(OverlayConfigService);
  private readonly elementRef = inject(ElementRef) as ElementRef<HTMLElement>;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  private readonly pointerMoveHandler = (event: PointerEvent) => this.onWindowPointerMove(event);
  private readonly pointerUpHandler = () => this.stopDrag();

  @Input({ required: true }) config!: OverlayConfig;
  @Input({ required: true }) visible!: boolean;

  form: OverlayConfig = { ...DEFAULT_CONFIG };
  activeSettingsTab: 'general' | 'beatleader' | 'song' = 'general';
  activeRankServiceTab: 'bl' | 'ss' = 'bl';
  modalPosition: { left: number; top: number } | null = null;
  isDragging = false;

  @Output() readonly save = new EventEmitter<OverlayConfig>();

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['config'] && this.config) {
      this.form = { ...this.config };
    }
  }

  ngOnDestroy(): void {
    this.stopDrag();
  }

  t(key: string): string {
    return this.configService.getText(this.form.lang, key);
  }

  setSettingsTab(tab: 'general' | 'beatleader' | 'song'): void {
    this.activeSettingsTab = tab;
  }

  setRankServiceTab(tab: 'bl' | 'ss'): void {
    this.activeRankServiceTab = tab;
  }

  saveSettings(): void {
    this.save.emit({ ...this.form });
  }

  restoreProxySettings(): void {
    this.form = {
      ...this.form,
      customProxy: DEFAULT_PROXY_CONFIG
    };
  }

  startDrag(event: PointerEvent): void {
    if (event.button !== 0) {
      return;
    }

    const modal = this.getModalElement();
    if (!modal) {
      return;
    }

    const rect = modal.getBoundingClientRect();
    this.dragOffsetX = event.clientX - rect.left;
    this.dragOffsetY = event.clientY - rect.top;
    this.isDragging = true;
    this.modalPosition = this.clampPosition(rect.left, rect.top, rect.width, rect.height);
    window.addEventListener('pointermove', this.pointerMoveHandler);
    window.addEventListener('pointerup', this.pointerUpHandler);
    window.addEventListener('pointercancel', this.pointerUpHandler);
    event.preventDefault();
  }

  private onWindowPointerMove(event: PointerEvent): void {
    if (!this.isDragging) {
      return;
    }

    const modal = this.getModalElement();
    if (!modal) {
      return;
    }

    const rect = modal.getBoundingClientRect();
    this.modalPosition = this.clampPosition(
      event.clientX - this.dragOffsetX,
      event.clientY - this.dragOffsetY,
      rect.width,
      rect.height
    );
  }

  private stopDrag(): void {
    this.isDragging = false;
    window.removeEventListener('pointermove', this.pointerMoveHandler);
    window.removeEventListener('pointerup', this.pointerUpHandler);
    window.removeEventListener('pointercancel', this.pointerUpHandler);
  }

  private getModalElement(): HTMLElement | null {
    return this.elementRef.nativeElement.querySelector('#settings-modal');
  }

  private clampPosition(left: number, top: number, width: number, height: number): { left: number; top: number } {
    const margin = 8;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(margin, window.innerHeight - height - margin);

    return {
      left: Math.min(Math.max(left, margin), maxLeft),
      top: Math.min(Math.max(top, margin), maxTop)
    };
  }
}
