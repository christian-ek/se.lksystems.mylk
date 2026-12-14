import { Driver } from "homey";
import type Homey from "homey/lib/Homey";
import { LkApi } from "../../lib/lk-api";
import type {
  DeviceItem,
  LoginData,
  RealEstateSelection,
} from "../../lib/driver-types";

class ArcSenseDriver extends Driver {
  public readonly homey!: Homey;

  private api!: LkApi;
  private selectedRealEstate: Partial<RealEstateSelection> = {};
  private email = "";
  private password = "";
  private listView = 1;

  async onInit(): Promise<void> {
    this.log("ArcSense driver has been initialized");

    this.homey.flow
      .getDeviceTriggerCard("arcsense_actuator_state_changed")
      .registerRunListener((args, state) => args.state === state.actuatorState);

    this.homey.flow
      .getConditionCard("arcsense_actuator_is_state")
      .registerRunListener((args) => {
        if (!args.device.hasCapability("actuator")) {
          throw new Error("This room has no linked actuator.");
        }
        const value = args.device.getCapabilityValue("actuator");
        return (
          typeof value === "boolean" &&
          args.state === (value ? "open" : "closed")
        );
      });
  }

  // biome-ignore lint/suspicious/noExplicitAny: Base type mismatch workaround
  async onPair(session: any): Promise<void> {
    this.log("onPair started");

    this.selectedRealEstate = {};
    this.listView = 1;

    session.setHandler("login", async (data: LoginData): Promise<boolean> => {
      return await this.onLogin(data);
    });

    session.setHandler("list_devices", async () => {
      return await this.onListDevices();
    });

    session.setHandler(
      "list_devices_selection",
      async (data: RealEstateSelection[]) => {
        return await this.onListDeviceSelection(data);
      }
    );
  }

  private async onLogin(data: LoginData): Promise<boolean> {
    this.log("Login handler called");

    this.email = data.username;
    this.password = data.password;

    try {
      this.api = await LkApi.verifyCredentials(
        this.email,
        this.password,
        this.homey
      );

      const userInfo = await this.api.getUserInfo();
      this.log("Login successful for user ID:", userInfo.userId || "unknown");

      return true;
    } catch (error) {
      this.error("Login failed:", error);
      return false;
    }
  }

  private async onListDevices(): Promise<RealEstateSelection[] | DeviceItem[]> {
    this.log("handler: list_devices");
    if (this.listView === 1) {
      this.listView = 2;
      return await this.onPairListRealEstates();
    }

    this.listView = 1;
    return await this.onPairListArcDevices();
  }

  private async onListDeviceSelection(
    data: RealEstateSelection[]
  ): Promise<void> {
    this.log("onListDeviceSelection()");

    if (data && data.length > 0) {
      this.selectedRealEstate = data[0];
      this.log("Real estate selected:", this.selectedRealEstate.name);
    }
  }

  private async onPairListRealEstates(): Promise<RealEstateSelection[]> {
    this.log("onPairListRealEstates()");

    if (!this.api) {
      this.error("API not initialized before listing real estates.");
      return [];
    }

    try {
      const userInfo = await this.api.getUserInfo();

      if (!userInfo.userId) {
        throw new Error("User ID is null");
      }

      const structure = await this.api.getUserStructure(userInfo.userId);
      this.log(`Found ${structure.length} real estates`);

      const devices = structure.map((estate) => ({
        name: estate.name || `Estate ${estate.realestateId}`,
        data: {
          id: estate.realestateId || "",
          name: estate.name,
          address: estate.address,
          city: estate.city,
        },
        icon: "../../../assets/house.svg",
      }));

      return devices;
    } catch (error) {
      this.error("Error listing real estates:", error);
      return [];
    }
  }

  private async onPairListArcDevices(): Promise<DeviceItem[]> {
    this.log("onPairListArcDevices()");

    if (!this.api) {
      this.error("API not initialized before listing devices.");
      return [];
    }

    try {
      const realEstateId = this.selectedRealEstate?.data?.id;
      if (!realEstateId) {
        this.error("No real estate selected - cannot list devices");
        return [];
      }

      this.log(
        `Listing ArcSense devices for "${this.selectedRealEstate.name}" (${realEstateId})`
      );

      const devices = await this.api.getRealEstateMachines(realEstateId);

      for (const device of devices) {
        this.log(
          `Machine ${device.identity}: type=${device.deviceType} role=${device.deviceRole} group=${device.deviceGroup} zone=${device.zone?.zoneName}`
        );
      }

      // ArcSense room sensors and ArcTune share deviceType "arc-sense" and
      // differ only in deviceRole, so match on type alone.
      const arcSenseDevices = devices.filter(
        (device) => device.deviceType?.toLowerCase() === "arc-sense"
      );

      this.log(`Found ${arcSenseDevices.length} ArcSense devices`);

      const deviceItems: DeviceItem[] = [];
      for (const device of arcSenseDevices) {
        if (!device.identity) {
          this.log("Skipping device with null identity");
          continue;
        }

        const zoneName = device.zone?.zoneName || "Unknown Room";
        const deviceName = `ArcSense - ${zoneName}`;

        // Get device configuration to check if it's wired
        let wired = false;
        try {
          const config = await this.api.getArcSenseConfiguration(
            device.identity
          );
          wired = !!config.wired;
        } catch (configError) {
          this.error(
            `Failed to get config for ${device.identity}: ${configError}`
          );
        }

        this.log(`Adding device: ${deviceName} (${device.identity})`);
        deviceItems.push({
          name: deviceName,
          data: {
            id: device.identity,
            mac: device.identity,
            externalId: device.externalId,
            realestateId: device.realestateId,
            realestateMachineId: device.realestateMachineId,
            wired,
          },
          settings: {
            email: this.email,
            password: this.password,
          },
        });
      }

      return deviceItems;
    } catch (error) {
      this.error("Error listing devices:", error);
      return [];
    }
  }
}

module.exports = ArcSenseDriver;
