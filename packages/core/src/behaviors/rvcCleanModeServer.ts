/**
 * @file packages/core/src/behaviors/rvcCleanModeServer.ts
 * @description This file contains the MatterbridgeRvcCleanModeServer class of Matterbridge.
 * @author Luca Liguori
 * @created 2026-12-24
 * @version 1.0.0
 * @license Apache-2.0
 *
 * Copyright 2026, 2027, 2028 Luca Liguori.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { RvcCleanModeServer } from '@matter/node/behaviors/rvc-clean-mode';
import { ModeBase } from '@matter/types/clusters/mode-base';
import { RvcCleanMode } from '@matter/types/clusters/rvc-clean-mode';
import { RvcRunMode } from '@matter/types/clusters/rvc-run-mode';

import type { MatterbridgeEndpoint } from '../matterbridgeEndpoint.js';
import { MatterbridgeServer } from './matterbridgeServer.js';
import { MatterbridgeRvcRunModeServer } from './rvcRunModeServer.js';

/**
 * RVC clean mode server that validates and applies clean mode changes.
 */
export class MatterbridgeRvcCleanModeServer extends RvcCleanModeServer {
  /** The endpoint that owns this behavior. Narrowed to MatterbridgeEndpoint: this server is only ever added to a Matterbridge endpoint. */
  declare readonly endpoint: MatterbridgeEndpoint;

  /**
   * Handles the RvcCleanMode `ChangeToMode` command.
   *
   * @remarks
   * Matter 1.6.1 Application Cluster § 7.3.4.1 (DIRECTMODECH): if RVC Run Mode CurrentMode has no Idle
   * mode tag, a clean-mode change is such a change: "If the implementation does not support such a change, the ChangeToModeResponse command SHALL have the StatusCode
   * field set to the InvalidInMode value." DirectModeChange enables it.
   *
   * @param {ModeBase.ChangeToModeRequest} request - Mode change request payload.
   * @returns {ModeBase.ChangeToModeResponse} Command response with change status.
   */
  override async changeToMode(request: ModeBase.ChangeToModeRequest): Promise<ModeBase.ChangeToModeResponse> {
    const device = this.endpoint.stateOf(MatterbridgeServer);
    device.log.info(`MatterbridgeRvcCleanModeServer: changing mode to ${request.newMode} (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`);
    await device.commandHandler.executeHandler('RvcCleanMode.changeToMode', {
      command: 'changeToMode',
      request,
      cluster: RvcCleanModeServer.id,
      attributes: this.state,
      endpoint: this.endpoint,
      context: this.context,
    });
    const supported = this.state.supportedModes.find((mode) => mode.mode === request.newMode);
    // Matter 1.6.1 Application Cluster § 1.10.7.1.1: Respond with UnsupportedMode when NewMode matches no SupportedModes entry.
    if (!supported) {
      device.log.error(
        `MatterbridgeRvcCleanModeServer: changeToMode called with unsupported newMode ${request.newMode} (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`,
      );
      return { status: ModeBase.ModeChangeStatus.UnsupportedMode, statusText: 'Unsupported mode' };
    }
    // Matter 1.6.1 Application Cluster § 1.10.7.1.1: Respond with Success when NewMode is already the CurrentMode.
    if (request.newMode === this.state.currentMode) {
      return { status: ModeBase.ModeChangeStatus.Success, statusText: 'Already in requested mode' };
    }
    const runModeState = this.agent.get(MatterbridgeRvcRunModeServer).state;
    const runModeIsIdle = runModeState.supportedModes.some(
      (mode) => mode.mode === runModeState.currentMode && mode.modeTags.some((tag) => tag.value === (RvcRunMode.ModeTag.Idle as number)),
    );
    // Matter 1.6.1 Application Cluster § 7.3.4.1: Without DirectModeChange, respond with InvalidInMode to a clean mode change while the RVC Run Mode CurrentMode is not Idle.
    if (!this.features.directModeChange && !runModeIsIdle) {
      device.log.debug(
        `MatterbridgeRvcCleanModeServer: changeToMode rejected while RVC Run Mode ${runModeState.currentMode} is non-Idle (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`,
      );
      return { status: ModeBase.ModeChangeStatus.InvalidInMode, statusText: 'Clean mode cannot change while operating' };
    }
    // Matter 1.6.1 Application Cluster § 1.10.7.1.1: On a successful transition set CurrentMode to NewMode.
    this.state.currentMode = request.newMode;
    device.log.debug(
      `MatterbridgeRvcCleanModeServer: changeToMode called with newMode ${request.newMode} => ${supported.label} (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`,
    );
    this.endpoint.emitCommand(RvcCleanMode, 'changeToMode', request, this.context);
    return { status: ModeBase.ModeChangeStatus.Success, statusText: 'Success' };
  }
}
