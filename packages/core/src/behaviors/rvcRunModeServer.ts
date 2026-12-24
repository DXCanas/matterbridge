/**
 * @file packages/core/src/behaviors/rvcRunModeServer.ts
 * @description This file contains the MatterbridgeRvcRunModeServer class of Matterbridge.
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

import { RvcRunModeServer } from '@matter/node/behaviors/rvc-run-mode';
import { ModeBase } from '@matter/types/clusters/mode-base';
import { RvcOperationalState } from '@matter/types/clusters/rvc-operational-state';
import { RvcRunMode } from '@matter/types/clusters/rvc-run-mode';

import type { MatterbridgeEndpoint } from '../matterbridgeEndpoint.js';
import { MatterbridgeServer } from './matterbridgeServer.js';
import { MatterbridgeRvcOperationalStateServer } from './rvcOperationalStateServer.js';

/**
 * RVC run mode server that validates and applies run mode changes.
 */
export class MatterbridgeRvcRunModeServer extends RvcRunModeServer {
  /** The endpoint that owns this behavior. Narrowed to MatterbridgeEndpoint: this server is only ever added to a Matterbridge endpoint. */
  declare readonly endpoint: MatterbridgeEndpoint;

  /**
   * Handles the RvcRunMode `ChangeToMode` command.
   *
   * @remarks
   * Matter 1.6.1 Application Cluster § 7.2.4.1 (DIRECTMODECH): while CurrentMode has no Idle mode tag,
   * changing directly to another non-Idle mode is such a change: "If the implementation does not support such a change, the ChangeToModeResponse command SHALL have the StatusCode
   * field set to the InvalidInMode value." DirectModeChange enables it.
   * Changing to an Idle-tagged mode remains allowed because that is how the RVC device type stops an operation
   * (Matter 1.6.1 Device Library § 12.1.6.4.2).
   *
   * @param {ModeBase.ChangeToModeRequest} request - Mode change request payload.
   * @returns {ModeBase.ChangeToModeResponse} Command response with change status.
   */
  override async changeToMode(request: ModeBase.ChangeToModeRequest): Promise<ModeBase.ChangeToModeResponse> {
    const device = this.endpoint.stateOf(MatterbridgeServer);
    device.log.info(`MatterbridgeRvcRunModeServer: changing mode to ${request.newMode} (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`);
    await device.commandHandler.executeHandler('RvcRunMode.changeToMode', {
      command: 'changeToMode',
      request,
      cluster: RvcRunModeServer.id,
      attributes: this.state,
      endpoint: this.endpoint,
      context: this.context,
    });
    const supported = this.state.supportedModes.find((mode) => mode.mode === request.newMode);
    // Matter 1.6.1 Application Cluster § 1.10.7.1.1: Respond with UnsupportedMode when NewMode matches no SupportedModes entry.
    if (!supported) {
      device.log.error(
        `MatterbridgeRvcRunModeServer: changeToMode called with unsupported newMode ${request.newMode} (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`,
      );
      return { status: ModeBase.ModeChangeStatus.UnsupportedMode, statusText: 'Unsupported mode' };
    }
    const currentIsIdle = this.state.supportedModes.some(
      (mode) => mode.mode === this.state.currentMode && mode.modeTags.some((tag) => tag.value === (RvcRunMode.ModeTag.Idle as number)),
    );
    const requestedIsIdle = supported.modeTags.some((tag) => tag.value === (RvcRunMode.ModeTag.Idle as number));
    // Matter 1.6.1 Application Cluster § 7.2.4.1: Without DirectModeChange, respond with InvalidInMode to a change from a non-Idle mode to another non-Idle mode.
    if (request.newMode !== this.state.currentMode && !this.features.directModeChange && !currentIsIdle && !requestedIsIdle) {
      device.log.debug(
        `MatterbridgeRvcRunModeServer: changeToMode rejected direct non-Idle mode change from ${this.state.currentMode} to ${request.newMode} (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`,
      );
      return { status: ModeBase.ModeChangeStatus.InvalidInMode, statusText: 'Direct mode change is not supported while operating' };
    }
    // Matter 1.6.1 Application Cluster § 1.10.7.1.1: Respond with Success when NewMode is already the CurrentMode.
    if (request.newMode === this.state.currentMode) {
      return { status: ModeBase.ModeChangeStatus.Success, statusText: 'Already in requested mode' };
    }
    // Matter 1.6.1 Application Cluster § 1.10.7.1.1: On a successful transition set CurrentMode to NewMode.
    this.state.currentMode = request.newMode;
    const operationalState = this.agent.get(MatterbridgeRvcOperationalStateServer);
    if (supported.modeTags.find((tag) => tag.value === (RvcRunMode.ModeTag.Cleaning as number))) {
      device.log.debug(`MatterbridgeRvcRunModeServer: changeToMode called with newMode Cleaning => Running (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`);
      // Matter 1.6.1 Application Cluster § 1.14.7.2.2: A new operation starts, so start timing TotalOperationalTime for the OperationCompletion event.
      operationalState.beginOperation();
      // Matter 1.6.1 Application Cluster § 7.2.7.2.2: A Cleaning mode means the device was asked to clean, so it is actively Running.
      operationalState.state.operationalState = RvcOperationalState.OperationalState.Running;
      this.endpoint.emitCommand(RvcRunMode, 'changeToMode', request, this.context);
      return { status: ModeBase.ModeChangeStatus.Success, statusText: 'Running' };
    } else if (supported.modeTags.find((tag) => tag.value === (RvcRunMode.ModeTag.Idle as number))) {
      device.log.debug(`MatterbridgeRvcRunModeServer: changeToMode called with newMode Idle => SeekingCharger (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`);
      // Matter 1.6.1 Application Cluster § 1.14.7.2: The overall operation ends, so generate the OperationCompletion event.
      operationalState.completeOperation();
      // Matter 1.6.1 Application Cluster § 7.2.7.2.1: In an Idle mode the device performs auxiliary actions such as seeking the charger.
      operationalState.state.operationalState = RvcOperationalState.OperationalState.SeekingCharger;
      this.endpoint.emitCommand(RvcRunMode, 'changeToMode', request, this.context);
      return { status: ModeBase.ModeChangeStatus.Success, statusText: 'Seeking charger' };
    }
    device.log.debug(
      `MatterbridgeRvcRunModeServer: changeToMode called with newMode ${request.newMode} => ${supported.label} (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`,
    );
    // Matter 1.6.1 Application Cluster § 1.14.7.2.2: A new operation starts, so start timing TotalOperationalTime for the OperationCompletion event.
    operationalState.beginOperation();
    // Matter 1.6.1 Application Cluster § 7.2.7.2: A non-Idle mode is a main operation of the device, so it is Running.
    operationalState.state.operationalState = RvcOperationalState.OperationalState.Running;
    this.endpoint.emitCommand(RvcRunMode, 'changeToMode', request, this.context);
    return { status: ModeBase.ModeChangeStatus.Success, statusText: 'Success' };
  }
}
